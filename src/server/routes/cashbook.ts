import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { one, pool, rows, tx, type Db } from '../db.ts'
import { allocate, createReceipt, deleteReceipt, editReceipt, settleRefunds } from '../engine.ts'
import { receiptMessage } from '../notify.ts'
import { AppError, assertBranch, bad, dates, f, like, notFound, page, parse, r2, route, scopeBranch, targetBranch, today, Where } from '../http.ts'
import { audit, foreign, head, linkFiles, nextNo, post, useAccount, voidJournal, type Line } from '../ledger.ts'

export const TYPES = {
  EXPENSE: 'Daily Operating Expense', PAYMENT: 'Vendor / Supplier Payment', BSP_PAYMENT: 'Airline / BSP Payment', AGENT_PAYMENT: 'Agent / Sub-Agent Payment',
  DUE_COLLECTION: 'Client Due Collection', AGENT_INFLOW: 'Received from Agent / Vendor', DIRECT_SALE: 'Counter Direct Sale / Income', CUSTOMER_REFUND: 'Money Returned to Client',
  BANK_DEPOSIT: 'Bank Deposit (Cash to Bank)', BANK_WITHDRAWAL: 'Bank Withdrawal (Bank to Cash)', BANK_TRANSFER: 'Bank to Bank Transfer', DRAWER_TRANSFER: 'Cash Drawer Transfer',
} as const
type T = keyof typeof TYPES
const CONTRA: T[] = ['BANK_DEPOSIT', 'BANK_WITHDRAWAL', 'BANK_TRANSFER', 'DRAWER_TRANSFER']
const VENDOR: T[] = ['PAYMENT', 'BSP_PAYMENT', 'AGENT_PAYMENT', 'AGENT_INFLOW']

const entry = z.object({
  date: f.date, type: z.enum(Object.keys(TYPES) as [T, ...T[]]), head_id: f.idOpt, client_id: f.idOpt, vendor_id: f.idOpt, product: f.text(60), sub_type: f.text(60),
  method: z.enum(['CASH', 'BANK']).default('CASH'), account_id: f.idOpt, to_account_id: f.idOpt, amount: f.amount, charge: f.money,
  currency: f.text(3).optional(), fx_rate: z.coerce.number().min(0).max(1e6).optional(), fx_amount: f.money.optional(),
  reference_no: f.text(80), trx_no: f.text(80), particulars: f.text(500), files: f.ids, branch_id: f.idOpt,
})

export async function createEntry(c: Db, user: any, raw: unknown) {
  const b = parse(entry, raw)
  if (b.date > (await today(c))) throw bad('The date cannot be in the future')
  const branchId = await targetBranch(c, user, b.branch_id)
  const contra = CONTRA.includes(b.type)

  if (b.type === 'DUE_COLLECTION' || b.type === 'CUSTOMER_REFUND') {
    const cl = b.client_id && await one(c, 'select id, name, branch_id from clients where id=$1 and deleted_at is null', [b.client_id])
    if (!cl) throw bad('Choose the client')
    assertBranch(user, cl.branch_id)
    const out = b.type === 'CUSTOMER_REFUND'
    const r = await createReceipt(c, user, { date: b.date, branchId, clientId: cl.id, direction: out ? 'OUT' : 'IN', origin: out ? 'REFUND' : 'COLLECTION', method: b.method, accountId: b.account_id, amount: b.amount, trx_no: b.trx_no || b.reference_no, note: b.particulars, currency: b.currency, fx_rate: b.fx_rate, fx_amount: b.fx_amount })
    if (out) await settleRefunds(c, cl.id, r.id, b.amount, b.date)
    else await allocate(c, cl.id, 'RECEIPT', r.id, b.amount, b.date)
    await linkFiles(c, user, b.files, 'receipt', r.id)
    await audit(c, user, 'CREATE', 'receipt', r.id, `${TYPES[b.type]} ${r.receipt_no}, ${cl.name}, ${b.amount.toFixed(2)}`)
    if (!out) await receiptMessage(c, user, r.id)
    return { voucher_no: r.receipt_no, receipt_id: r.id }
  }

  const x = await work(c, user, b, branchId)
  const no = await nextNo(c, contra ? 'TRF' : 'CBV')
  const e = await one(c, `insert into cash_entries (voucher_no, edate, branch_id, txn_type, head_id, client_id, vendor_id, product, sub_type, method, account_id, to_account_id, amount, charge, currency, fx_rate, fx_amount, reference_no, trx_no, particulars, created_by)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) returning id`, [no, b.date, branchId, ...x.row, user.id])
  const j = await post(c, { voucher: no, date: b.date, branchId, module: contra ? 'TRANSFER' : 'CASHBOOK', type: b.type, refTable: 'cash_entries', refId: e!.id, narration: [x.who, b.particulars].filter(Boolean).join(', '), reference: b.reference_no || b.trx_no, userId: user.id }, x.lines)
  await c.query('update cash_entries set journal_id=$2 where id=$1', [e!.id, j])
  await linkFiles(c, user, b.files, 'cash_entry', e!.id)
  await audit(c, user, 'CREATE', 'cash_entry', e!.id, `${TYPES[b.type]} ${no}, ${x.who}, ${b.amount.toFixed(2)}`)
  return { id: e!.id, voucher_no: no }
}

/** Check an entry that is not a client receipt, and work out its accounts, ledger lines and stored values. */
async function work(c: Db, user: any, b: z.output<typeof entry>, branchId: number) {
  const contra = CONTRA.includes(b.type)
  const method = b.type === 'BANK_DEPOSIT' || b.type === 'DRAWER_TRANSFER' ? 'CASH' : b.type === 'BANK_WITHDRAWAL' || b.type === 'BANK_TRANSFER' ? 'BANK' : b.method
  const acc = await useAccount(c, user, b.account_id, method, contra ? undefined : branchId)
  let to: { id: number; name: string } | null = null
  if (contra) {
    to = await one(c, 'select * from accounts where id=$1 and is_active', [b.to_account_id]) as any
    if (!to) throw bad('Choose the account the money goes to')
    if (to.id === acc.id) throw bad('Choose two different accounts')
    const cashSide = (to as any).kind === 'CASH'
    if (cashSide !== (b.type === 'BANK_WITHDRAWAL' || b.type === 'DRAWER_TRANSFER')) throw bad(cashSide ? 'The money must go to a bank account' : 'The money must go to a cash drawer')
  }
  const fx = foreign(b, b.amount)
  let lines: Line[] = [], who = ''
  if (contra) {
    lines = [{ e: 'ACCOUNT', id: to!.id, dr: b.amount }, { e: 'ACCOUNT', id: acc.id, cr: r2(b.amount + b.charge) }, { e: 'HEAD', id: await head(c, 'BANK_CHARGE'), dr: b.charge }]
    who = `${acc.name} → ${to!.name}`
  } else if (VENDOR.includes(b.type)) {
    const v = b.vendor_id && await one(c, 'select id, name from vendors where id=$1', [b.vendor_id])
    if (!v) throw bad('Choose the agent / vendor')
    const inn = b.type === 'AGENT_INFLOW'
    lines = [{ e: 'VENDOR', id: v.id, dr: inn ? 0 : b.amount, cr: inn ? b.amount : 0 }, { e: 'ACCOUNT', id: acc.id, dr: inn ? b.amount : 0, cr: inn ? 0 : b.amount }]
    who = v.name
  } else {
    const h = b.head_id && await one(c, `select id, name, kind from heads where id=$1 and is_active and grp<>'SYSTEM'`, [b.head_id])
    if (!h) throw bad('Choose the category / head')
    const sale = b.type === 'DIRECT_SALE'
    if (sale !== (h.kind === 'INCOME')) throw bad(sale ? 'Choose an income head' : 'Choose an expense or cost head')
    if (b.type === 'EXPENSE' && !b.particulars) throw bad('Write what the expense was for')
    lines = [{ e: 'HEAD', id: h.id, dr: sale ? 0 : b.amount, cr: sale ? b.amount : 0 }, { e: 'ACCOUNT', id: acc.id, dr: sale ? b.amount : 0, cr: sale ? 0 : b.amount }]
    who = h.name
  }
  if (b.type === 'DIRECT_SALE' && b.client_id) {
    const cl = await one(c, 'select name, branch_id from clients where id=$1 and deleted_at is null', [b.client_id])
    if (!cl) throw bad('Choose the client')
    assertBranch(user, cl.branch_id)
    who = `${who}, ${cl.name}`
  }
  return { lines, who, row: [b.type, contra || VENDOR.includes(b.type) ? null : b.head_id, b.type === 'DIRECT_SALE' ? b.client_id : null, VENDOR.includes(b.type) ? b.vendor_id : null, b.product, b.sub_type, method, acc.id, to?.id ?? null, b.amount, contra ? b.charge : 0, fx.currency, fx.fx_rate, fx.fx_amount, b.reference_no, b.trx_no, b.particulars] }
}

/** Correct an entry. It keeps its voucher number; the old posting is voided and a new one written. */
async function editEntry(c: Db, user: any, id: number, raw: unknown) {
  const old = await one(c, 'select * from cash_entries where id=$1 and deleted_at is null for update', [id])
  if (!old) throw notFound('Entry')
  assertBranch(user, old.branch_id)
  const b = parse(entry, raw), contra = CONTRA.includes(b.type)
  if (b.date > (await today(c))) throw bad('The date cannot be in the future')
  if (b.type === 'DUE_COLLECTION' || b.type === 'CUSTOMER_REFUND' || contra !== CONTRA.includes(old.txn_type)) throw bad('An entry cannot become this type. Delete it and enter it again.')
  const x = await work(c, user, b, old.branch_id)
  await voidJournal(c, old.journal_id, user.id)
  const j = await post(c, { voucher: old.voucher_no, date: b.date, branchId: old.branch_id, module: contra ? 'TRANSFER' : 'CASHBOOK', type: b.type, refTable: 'cash_entries', refId: id, narration: [x.who, b.particulars].filter(Boolean).join(', '), reference: b.reference_no || b.trx_no, userId: user.id }, x.lines)
  await c.query(`update cash_entries set edate=$2, txn_type=$3, head_id=$4, client_id=$5, vendor_id=$6, product=$7, sub_type=$8, method=$9, account_id=$10, to_account_id=$11, amount=$12, charge=$13, currency=$14, fx_rate=$15, fx_amount=$16, reference_no=$17, trx_no=$18, particulars=$19, journal_id=$20, updated_at=now() where id=$1`, [id, b.date, ...x.row, j])
  await linkFiles(c, user, b.files, 'cash_entry', id)
  const now = await one(c, 'select * from cash_entries where id=$1', [id])
  await audit(c, user, 'UPDATE', 'cash_entry', id, `${old.voucher_no} edited, ${old.amount.toFixed(2)} to ${b.amount.toFixed(2)}`, Object.fromEntries(Object.keys(now).filter(k => !['updated_at', 'journal_id'].includes(k) && JSON.stringify(now[k]) !== JSON.stringify(old[k])).map(k => [k, [old[k], now[k]]])))
  return { voucher_no: old.voucher_no }
}

const TAB: Record<string, string> = {
  all: 'true', manual: `(j.ref_table='cash_entries' or j.txn_type='COLLECTION')`, expense: `j.txn_type='EXPENSE'`, due: `j.txn_type in ('COLLECTION','AGENT_INFLOW')`,
  vendor: `j.txn_type in ('PAYMENT','BSP_PAYMENT','AGENT_PAYMENT')`, refunds: `j.txn_type='REFUND'`, contra: `j.module='TRANSFER'`, direct: `j.txn_type='DIRECT_SALE'`,
}
const SUMS = `coalesce(sum(l.debit) filter (where a.kind='CASH'),0) cash_in, coalesce(sum(l.credit) filter (where a.kind='CASH'),0) cash_out,
  coalesce(sum(l.debit) filter (where a.kind<>'CASH'),0) bank_in, coalesce(sum(l.credit) filter (where a.kind<>'CASH'),0) bank_out`

export default async function cashbook(app: FastifyInstance) {
  route(app, 'POST', '/cashbook', 'cashbook.create', async ({ user, body }) => tx(c => createEntry(c, user, body)))

  route(app, 'GET', '/cashbook', 'cashbook.view', async ({ user, q }) => {
    const d = dates(q)
    const w = new Where().add('j.voided_at is null').add(TAB[q.tab] ?? 'true').when(scopeBranch(user, q), 'a.branch_id = ?').when(d.from, 'j.jdate >= ?').when(d.to, 'j.jdate <= ?')
      .when(Number(q.head) || null, 'ce.head_id = ?').when(q.method === 'CASH' || q.method === 'BANK' ? q.method : null, `case when ? = 'CASH' then a.kind = 'CASH' else a.kind <> 'CASH' end`)
      .when(like(q.search), '(j.voucher_no ilike ? or j.narration ilike ? or j.reference_no ilike ?)')
    const flow = q.flow === 'in' ? 'having sum(l.debit) > sum(l.credit)' : q.flow === 'out' ? 'having sum(l.credit) > sum(l.debit)' : ''
    const src = `from journals j join journal_lines l on l.journal_id=j.id and l.entity='ACCOUNT' join accounts a on a.id=l.entity_id join branches b on b.id=j.branch_id
      left join cash_entries ce on j.ref_table='cash_entries' and ce.id=j.ref_id left join heads h on h.id=ce.head_id
      left join receipts r on j.ref_table='receipts' and r.id=j.ref_id ${w}`
    const grp = `group by j.id, b.name, h.name, ce.id, r.id ${flow}`
    const list = await rows(pool, `select j.id, j.jdate date, j.voucher_no, j.module, j.txn_type, j.narration particulars, j.reference_no, j.ref_table, j.ref_id, b.name branch_name,
        h.name head_name, string_agg(distinct a.name, ' → ') account_name, case when bool_or(a.kind<>'CASH') and bool_or(a.kind='CASH') then 'Cash / Bank' when bool_or(a.kind='CASH') then 'Cash' else 'Bank / Online' end method,
        coalesce(r.verify_status,'POSTED') status, ${SUMS},
        (select count(*)::int from files x where (x.entity='cash_entry' and x.entity_id=ce.id) or (x.entity='receipt' and x.entity_id=r.id)) attachments
      ${src} ${grp} order by j.jdate desc, j.id desc ${page(q)}`, w.args)
    const t = await one(pool, `select count(*)::int total, coalesce(sum(cash_in),0) cash_in, coalesce(sum(cash_out),0) cash_out, coalesce(sum(bank_in),0) bank_in, coalesce(sum(bank_out),0) bank_out from (select j.id, ${SUMS} ${src} ${grp}) x`, w.args)
    return { rows: list.map(r => ({ ...r, type_name: r.module === 'RECEIPT' ? { SALE: 'Ticket / service sale', COLLECTION: 'Client Due Collection', REFUND: 'Client refund' }[r.txn_type as string] : TYPES[r.txn_type as T] ?? r.module })), total: t!.total, summary: t }
  })

  // ---------- corrections ----------
  const mayEdit = (user: any, contra: boolean) => { if (!user.permissions.includes('*') && !user.permissions.includes('cashbook.edit') && !(contra && user.permissions.includes('transfer.manage'))) throw new AppError(403, 'You do not have permission for this') }
  route(app, 'GET', '/cashbook/entries/:id', ['cashbook.edit', 'transfer.manage'], async ({ user, id }) => {
    const e = await one(pool, 'select * from cash_entries where id=$1 and deleted_at is null', [id])
    if (!e) throw notFound('Entry')
    assertBranch(user, e.branch_id)
    return e
  })
  route(app, 'PUT', '/cashbook/entries/:id', ['cashbook.edit', 'transfer.manage'], async ({ user, id, body }) => tx(async c => {
    mayEdit(user, !!(await one(c, 'select 1 from cash_entries where id=$1 and to_account_id is not null', [id])))
    return editEntry(c, user, id, body)
  }))
  route(app, 'GET', '/cashbook/receipts/:id', 'cashbook.edit', async ({ user, id }) => {
    const r = await one(pool, 'select r.*, k.name client_name from receipts r join clients k on k.id=r.client_id where r.id=$1 and r.deleted_at is null', [id])
    if (!r) throw notFound('Receipt')
    assertBranch(user, r.branch_id)
    return r
  })
  route(app, 'PUT', '/cashbook/receipts/:id', 'cashbook.edit', async ({ user, id, body }) => tx(async c => {
    const r = await one(c, 'select branch_id from receipts where id=$1 and deleted_at is null', [id])
    if (!r) throw notFound('Receipt')
    assertBranch(user, r.branch_id)
    const b = parse(z.object({ date: f.date, method: z.enum(['CASH', 'BANK']), account_id: f.idOpt, amount: f.amount, trx_no: f.text(80), note: f.text(500), currency: f.text(3).optional(), fx_rate: z.coerce.number().min(0).max(1e6).optional(), fx_amount: f.money.optional(), files: f.ids }), body)
    if (b.date > (await today(c))) throw bad('The date cannot be in the future')
    await linkFiles(c, user, b.files, 'receipt', id)
    return editReceipt(c, user, id, b)
  }))
  /** One receipt with everything its printed slip shows. */
  route(app, 'GET', '/receipts/:id', ['cashbook.view', 'sales.view', 'due.view', 'clients.view'], async ({ user, id }) => {
    const r = await one(pool, `select r.*, a.name account_name, u.name created_by_name, k.name client_name, k.code client_code, k.mobile client_mobile, k.email client_email,
        coalesce((select sum(debit-credit) from v_ledger l where l.entity='CLIENT' and l.entity_id=r.client_id),0) client_balance
      from receipts r join accounts a on a.id=r.account_id join clients k on k.id=r.client_id left join users u on u.id=r.created_by where r.id=$1 and r.deleted_at is null`, [id])
    if (!r) throw notFound('Receipt')
    assertBranch(user, r.branch_id)
    return { receipt: r, branch: await one(pool, 'select name, address, phone, email from branches where id=$1', [r.branch_id]),
      on: await rows(pool, `select s.id, s.invoice_no, s.passenger_name, s.ticket_no, s.pnr, s.route, s.sell, s.due, a.amount from allocations a join v_sales s on s.id=a.sale_id where a.source='RECEIPT' and a.source_id=$1 order by a.id`, [id]) }
  })

  route(app, 'DELETE', '/cashbook/entries/:id', ['cashbook.delete', 'transfer.manage'], async ({ user, id }) => tx(async c => {
    const e = await one(c, 'select * from cash_entries where id=$1 and deleted_at is null for update', [id])
    if (!e) throw notFound('Entry')
    assertBranch(user, e.branch_id)
    const need = CONTRA.includes(e.txn_type) ? ['transfer.manage', 'cashbook.delete'] : ['cashbook.delete']
    if (!user.permissions.includes('*') && !need.some(p => user.permissions.includes(p))) throw new AppError(403, 'You do not have permission for this')
    await voidJournal(c, e.journal_id, user.id)
    await c.query('update cash_entries set deleted_at=now() where id=$1', [id])
    await audit(c, user, 'DELETE', 'cash_entry', id, `${e.voucher_no}, ${e.amount.toFixed(2)} deleted`, e)
  }))
  route(app, 'DELETE', '/cashbook/receipts/:id', 'cashbook.delete', async ({ user, id }) => tx(async c => {
    const r = await one(c, 'select branch_id from receipts where id=$1 and deleted_at is null', [id])
    if (!r) throw notFound('Receipt')
    assertBranch(user, r.branch_id)
    await deleteReceipt(c, user, id)
  }))

  // ---------- the day at a glance ----------
  route(app, 'GET', '/cashbook/day', 'cashbook.view', async ({ user, q }) => {
    const br = scopeBranch(user, q), d = dates(q), t = await today()
    const from = d.from ?? t, to = d.to ?? from
    const args = [from, to, br]
    const bal = await one(pool, `select coalesce(sum(debit-credit) filter (where a.kind='CASH' and jdate < $1),0) open_cash, coalesce(sum(debit-credit) filter (where a.kind<>'CASH' and jdate < $1),0) open_bank,
        coalesce(sum(debit-credit) filter (where a.kind='CASH' and jdate <= $2),0) close_cash, coalesce(sum(debit-credit) filter (where a.kind<>'CASH' and jdate <= $2),0) close_bank
      from v_ledger l join accounts a on a.id=l.entity_id where l.entity='ACCOUNT' and ($3::int is null or a.branch_id=$3)`, args)
    // both sides of a transfer are left out of the flow totals, because the money only changed place
    const flow = await one(pool, `select coalesce(sum(debit),0) inflow, coalesce(sum(credit),0) outflow from v_ledger l join accounts a on a.id=l.entity_id where l.entity='ACCOUNT' and l.module not in ('TRANSFER','OPENING') and l.jdate between $1 and $2 and ($3::int is null or a.branch_id=$3)`, args)
    const by = await rows(pool, `select j.txn_type, sum(l.debit) dr, sum(l.credit) cr from journals j join journal_lines l on l.journal_id=j.id and l.entity='ACCOUNT' join accounts a on a.id=l.entity_id where j.voided_at is null and j.jdate between $1 and $2 and ($3::int is null or a.branch_id=$3) group by 1`, args)
    const g = (k: string, side: 'dr' | 'cr' = 'dr') => by.find(x => x.txn_type === k)?.[side] ?? 0
    const s = await one(pool, `select coalesce(sum(sell),0) sales, coalesce(sum(profit),0) profit, coalesce(sum(due),0) due_now,
        count(*) filter (where category='TICKET')::int tickets, count(*) filter (where category='REISSUE')::int reissues from v_sales where op_status<>'VOIDED' and sale_date between $1 and $2 and ($3::int is null or branch_id=$3)`, args)
    const taken = await one(pool, `select coalesce(sum(al.amount),0) n from allocations al join receipts r on al.source='RECEIPT' and r.id=al.source_id and r.origin='SALE' join sales s on s.id=al.sale_id where s.deleted_at is null and s.op_status<>'VOIDED' and s.sale_date between $1 and $2 and ($3::int is null or s.branch_id=$3)`, args)

    const items = await rows(pool, `select j.id, j.module, j.txn_type, j.voucher_no, j.narration, ${SUMS} from journals j join journal_lines l on l.journal_id=j.id and l.entity='ACCOUNT' join accounts a on a.id=l.entity_id
      where j.voided_at is null and j.jdate between $1 and $2 and ($3::int is null or a.branch_id=$3) group by j.id order by j.id`, args)
    const left: any[] = [], right: any[] = []
    const tk = items.filter(i => i.txn_type === 'SALE')
    if (tk.length) left.push({ text: `Ticket and service sales (${tk.length} receipts)`, bank: r2(tk.reduce((x, i) => x + i.bank_in, 0)), cash: r2(tk.reduce((x, i) => x + i.cash_in, 0)) })
    for (const i of items.filter(i => i.txn_type !== 'SALE')) {
      if (i.cash_in || i.bank_in) left.push({ text: i.narration, voucher: i.voucher_no, bank: i.bank_in, cash: i.cash_in })
      if (i.cash_out || i.bank_out) right.push({ text: i.narration, voucher: i.voucher_no, bank: i.bank_out, cash: i.cash_out })
    }
    return {
      from, to, ...bal, inflow: flow!.inflow, outflow: flow!.outflow, sales: s!.sales, profit: s!.profit, tickets: s!.tickets, reissues: s!.reissues, due_generated: r2(s!.sales - taken!.n),
      collections: g('COLLECTION'), expenses: g('EXPENSE', 'cr'), deposits: g('BANK_DEPOSIT'), withdrawals: g('BANK_WITHDRAWAL'), refunds_paid: g('REFUND', 'cr'), sheet: { left, right },
    }
  })

  route(app, 'GET', '/cashbook/breakdown', 'cashbook.view', async ({ user, q }) => {
    const br = scopeBranch(user, q), d = dates(q), t = await today()
    const args = [d.from ?? t, d.to ?? d.from ?? t, br]
    const cut = `sale_date between $1 and $2 and ($3::int is null or branch_id=$3) and op_status<>'VOIDED'`
    return {
      branches: await rows(pool, `select branch_name, count(*) filter (where category='TICKET')::int tickets, count(*) filter (where category='BAGGAGE')::int baggage, count(*) filter (where category='REFUND')::int refunds,
        coalesce(sum(sell),0) sales, coalesce(sum(cost),0) cost, coalesce(sum(profit) filter (where category='REFUND'),0) refund_profit, coalesce(sum(profit) filter (where category='BAGGAGE'),0) baggage_profit,
        coalesce(sum(profit) filter (where category not in ('REFUND','BAGGAGE')),0) ticket_profit, coalesce(sum(profit),0) profit from v_sales where ${cut} group by 1 order by sales desc`, args),
      staff: await rows(pool, `select branch_name, sales_by_name, count(*) filter (where category='TICKET')::int tickets, coalesce(sum(sell),0) sales, coalesce(sum(cost),0) cost, coalesce(sum(profit),0) profit,
        coalesce(sum(cash_received),0) cash, coalesce(sum(bank_received),0) bank, coalesce(sum(due),0) due from v_sales where ${cut} group by 1,2 order by sales desc`, args),
      collection: await rows(pool, `select case when a.kind='CASH' then 'Cash in hand' else coalesce(nullif(a.bank_name,''),a.name) end bank, b.name branch_name, a.name account_name, count(distinct l.journal_id)::int receipts, sum(l.debit) amount
        from v_ledger l join accounts a on a.id=l.entity_id join branches b on b.id=a.branch_id where l.entity='ACCOUNT' and l.debit>0 and l.module in ('RECEIPT','CASHBOOK') and l.jdate between $1 and $2 and ($3::int is null or a.branch_id=$3)
        group by 1,2,3 order by amount desc`, args),
    }
  })

  route(app, 'GET', '/attachments/:entity/:id', ['sales.view', 'cashbook.view', 'due.view', 'clients.view'], async ({ user, id, req }) => {
    const entity = (req.params as any).entity
    if (!['sale', 'cash_entry', 'receipt', 'passport'].includes(entity)) throw notFound('File')
    return { rows: await rows(pool, 'select id, name, mime, size from files where entity=$1 and entity_id=$2 and ($3::int is null or branch_id=$3) order by id', [entity, id, user.all_branches ? null : user.branch_id]) }
  })
}
