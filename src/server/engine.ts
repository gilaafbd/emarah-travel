// The accounting rules for sales, refunds and client money live here and nowhere else.
import { one, rows, type Db } from './db.ts'
import { AppError, bad, r2, type User } from './http.ts'
import { audit, balance, foreign, head, linkFiles, nextNo, post, useAccount, voidJournal, type Line } from './ledger.ts'

export type Category = 'TICKET' | 'REISSUE' | 'REFUND' | 'VOID' | 'BAGGAGE' | 'EMD' | 'SERVICE'
const PREFIX: Record<Category, string> = { TICKET: 'AIT', REISSUE: 'RIS', REFUND: 'RFD', VOID: 'VOD', BAGGAGE: 'BAG', EMD: 'EMD', SERVICE: 'SRV' }
export const CATEGORY_NAME: Record<Category, string> = {
  TICKET: 'Air Ticket', REISSUE: 'Reissue', REFUND: 'Refund', VOID: 'Void Sale', BAGGAGE: 'Extra Baggage', EMD: 'EMD', SERVICE: 'Service Sale',
}
const OP: Record<Category, string> = { TICKET: 'ISSUED', REISSUE: 'REISSUED', REFUND: 'REFUNDED', VOID: 'VOID CHARGE', BAGGAGE: 'IN_PROCESS', EMD: 'ISSUED', SERVICE: 'DONE' }

export type SaleInput = {
  category: Category; sale_date: string; vendor_id: number | null; airline_id: number | null; service_id: number | null
  pnr: string; gds_pnr: string; airline_pnr: string; ticket_no: string; flight_date: string | null; return_date: string | null; route: string
  customer_type: 'WALK_IN' | 'REGULAR'; client_id: number | null; passenger_name: string; mobile: string; pax_type: string; passport_no: string
  sell: number; cost: number; base_fare: number; agent_refund: number; client_refund: number
  baggage_qty: number; baggage_weight: string; baggage_status: string; baggage_handler: string; central_pay_date: string | null; baggage_remarks: string
  remarks: string; sales_by: number | null; gds_item_id: number | null; void_original: boolean; group_no?: string
}
export type Money = {
  cash: number; cash_account_id: number | null; bank: number; bank_account_id: number | null
  currency?: string; fx_rate?: number; fx_amount?: number; trx_no: string
}

/** A walk-in customer becomes a light client record, found again by mobile, so their dues are never lost. */
export async function walkinClient(c: Db, u: User, branchId: number, name: string, mobile: string): Promise<number> {
  if (mobile) {
    const hit = await one(c, `select id from clients where branch_id=$1 and mobile=$2 and is_walkin and deleted_at is null order by (upper(name)=upper($3)) desc, id limit 1`, [branchId, mobile, name])
    if (hit) return hit.id
  }
  const r = await one(c, `insert into clients (code, name, mobile, branch_id, is_walkin, category_id, created_by)
    values ($1,$2,$3,$4,true,(select id from client_categories where name='Walk-in Customer'),$5) returning id`,
    [await nextNo(c, 'CL', 5), name, mobile, branchId, u.id])
  return r!.id
}

async function saleLines(c: Db, s: { category: Category; client_id: number; vendor_id: number | null; service_id: number | null; sell: number; cost: number; agent_refund: number; client_refund: number }): Promise<Line[]> {
  if (s.category === 'REFUND') return [
    { e: 'VENDOR', id: s.vendor_id!, dr: s.agent_refund },
    { e: 'CLIENT', id: s.client_id, cr: s.client_refund },
    { e: 'HEAD', id: await head(c, 'REFUND_PROFIT'), cr: r2(s.agent_refund - s.client_refund) },
  ]
  let key: string = s.category
  if (s.category === 'SERVICE') key = (await one(c, 'select grp from services where id=$1', [s.service_id]))!.grp
  const lines: Line[] = [{ e: 'CLIENT', id: s.client_id, dr: s.sell }, { e: 'HEAD', id: await head(c, `${key}_SALES`), cr: s.sell }]
  if (s.cost) lines.push({ e: 'HEAD', id: await head(c, `${key}_COST`), dr: s.cost }, { e: 'VENDOR', id: s.vendor_id!, cr: s.cost })
  return lines
}

async function checkRefs(c: Db, s: SaleInput) {
  const isRefund = s.category === 'REFUND'
  if (s.vendor_id && !(await one(c, 'select 1 from vendors where id=$1 and is_active', [s.vendor_id]))) throw bad('Choose an active agent / vendor')
  if (!s.vendor_id && (s.category !== 'SERVICE' || s.cost > 0)) throw bad('Choose the agent / vendor')
  if (s.category === 'SERVICE') { if (!s.service_id || !(await one(c, 'select 1 from services where id=$1', [s.service_id]))) throw bad('Choose the service') }
  else {
    if (!s.airline_id || !(await one(c, 'select 1 from airlines where id=$1', [s.airline_id]))) throw bad('Choose the airline')
    if (!s.ticket_no) throw bad('Ticket / EMD number is required')
    if (!s.pnr && s.category !== 'VOID') throw bad('PNR is required')
  }
  if (!isRefund && s.sell <= 0 && s.cost <= 0) throw bad('Enter the selling price')
  if (isRefund && s.agent_refund <= 0 && s.client_refund <= 0) throw bad('Enter the refund amounts')
}

export async function createSale(c: Db, u: User, branchId: number, s: SaleInput, files: number[] = []): Promise<{ id: number; invoice_no: string; client_id: number }> {
  await checkRefs(c, s)
  let clientId = s.client_id
  if (s.customer_type === 'REGULAR') {
    const cl = clientId && await one(c, 'select id, name, credit_limit, branch_id from clients where id=$1 and deleted_at is null and is_active for update', [clientId])
    if (!cl || (!u.all_branches && cl.branch_id !== u.branch_id)) throw bad('Choose the client')
  } else clientId = await walkinClient(c, u, branchId, s.passenger_name, s.mobile)

  const isRefund = s.category === 'REFUND'
  const v = isRefund ? { ...s, sell: 0, cost: 0, base_fare: 0 } : { ...s, agent_refund: 0, client_refund: 0 }
  let original: any = null
  if (s.ticket_no && ['REFUND', 'VOID', 'REISSUE', 'BAGGAGE'].includes(s.category))
    original = await one(c, `select id, branch_id, client_id from sales where ticket_no=$1 and category in ('TICKET','REISSUE') and deleted_at is null and op_status<>'VOIDED' and branch_id=$2 order by id desc limit 1`, [s.ticket_no, branchId])
  const salesBy = s.sales_by && u.all_branches ? s.sales_by : u.id

  const invoice = await nextNo(c, PREFIX[s.category], 5)
  const row = await one(c, `insert into sales (invoice_no, category, sale_date, branch_id, vendor_id, airline_id, service_id, pnr, gds_pnr, airline_pnr,
      ticket_no, flight_date, return_date, route, customer_type, client_id, passenger_name, mobile, pax_type, passport_no, sell, cost, base_fare,
      agent_refund, client_refund, op_status, baggage_qty, baggage_weight, baggage_status, baggage_handler, central_pay_date, baggage_remarks,
      group_no, original_sale_id, gds_item_id, sales_by, remarks, created_by)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38) returning id`,
    [invoice, s.category, s.sale_date, branchId, s.vendor_id, s.airline_id, s.service_id, s.pnr.toUpperCase(), s.gds_pnr.toUpperCase(), s.airline_pnr.toUpperCase(),
      s.ticket_no, s.flight_date, s.return_date, s.route.toUpperCase(), s.customer_type, clientId, s.passenger_name, s.mobile, s.pax_type, s.passport_no,
      v.sell, v.cost, v.base_fare, v.agent_refund, v.client_refund, OP[s.category], s.baggage_qty, s.baggage_weight,
      s.category === 'BAGGAGE' ? s.baggage_status || 'IN_PROCESS' : '', s.baggage_handler, s.central_pay_date, s.baggage_remarks,
      s.group_no ?? '', original?.id ?? null, s.gds_item_id, salesBy, s.remarks, u.id])
  const id = row!.id as number

  if (s.category === 'VOID' && s.void_original) {
    if (!original) throw bad('No active ticket with this number was found in this branch to void')
    await cancelSale(c, u, original.id)
  }
  await repost(c, u, id)
  if (s.gds_item_id) {
    const g = await c.query(`update gds_items set status='CONVERTED' where id=$1 and status='PENDING' and ($3::boolean or branch_id=$2)`, [s.gds_item_id, branchId, u.all_branches])
    if (!g.rowCount) throw bad('This GDS ticket was already confirmed')
  }
  await linkFiles(c, u, files, 'sale', id)
  await audit(c, u, 'CREATE', 'sale', id, `${CATEGORY_NAME[s.category]} ${invoice}, ${s.passenger_name}`)
  return { id, invoice_no: invoice, client_id: clientId! }
}

/** (Re)write the ledger posting of a sale from its stored row. */
export async function repost(c: Db, u: User, id: number) {
  const s = await one(c, 'select * from sales where id=$1', [id])
  await voidJournal(c, s.journal_id, u.id)
  const jid = await post(c, {
    voucher: s.invoice_no, date: s.sale_date, branchId: s.branch_id, module: 'SALE', type: s.category, refTable: 'sales', refId: id, userId: u.id,
    reference: s.ticket_no, narration: [CATEGORY_NAME[s.category as Category], s.passenger_name, s.ticket_no, s.pnr && `PNR ${s.pnr}`, s.route].filter(Boolean).join(', '),
  }, await saleLines(c, s))
  await c.query('update sales set journal_id=$2 where id=$1', [id, jid])
}

/** The ticket never happened for the airline: undo its posting; money already received stays as the client's credit. */
async function cancelSale(c: Db, u: User, id: number) {
  const s = await one(c, 'select * from sales where id=$1 for update', [id])
  await voidJournal(c, s.journal_id, u.id)
  await c.query('delete from allocations where sale_id=$1', [id])
  await c.query(`update sales set op_status='VOIDED', journal_id=null, updated_at=now() where id=$1`, [id])
  await audit(c, u, 'VOID', 'sale', id, `${s.invoice_no} voided`)
}

export type ReceiptInput = {
  date: string; branchId: number; clientId: number; direction: 'IN' | 'OUT'; origin: 'SALE' | 'COLLECTION' | 'REFUND'
  method: 'CASH' | 'BANK'; accountId: number | null; amount: number; trx_no?: string; note?: string; cashEntryId?: number
  currency?: string; fx_rate?: number; fx_amount?: number
}
export async function createReceipt(c: Db, u: User, r: ReceiptInput): Promise<{ id: number; receipt_no: string }> {
  const acc = await useAccount(c, u, r.accountId, r.method, r.branchId)
  const fx = foreign(r, r.amount)
  const no = await nextNo(c, r.direction === 'IN' ? 'MR' : 'PV', 5)
  const row = await one(c, `insert into receipts (receipt_no, rdate, branch_id, client_id, direction, origin, method, account_id, amount, currency, fx_rate, fx_amount, trx_no, note, cash_entry_id, created_by)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) returning id`,
    [no, r.date, r.branchId, r.clientId, r.direction, r.origin, r.method, acc.id, r.amount, fx.currency, fx.fx_rate, fx.fx_amount, r.trx_no ?? '', r.note ?? '', r.cashEntryId ?? null, u.id])
  await postReceipt(c, u, row!.id)
  return { id: row!.id, receipt_no: no }
}
/** (Re)write the ledger posting of a receipt from its stored row. */
async function postReceipt(c: Db, u: User, id: number) {
  const r = await one(c, 'select r.*, k.name client_name from receipts r join clients k on k.id=r.client_id where r.id=$1', [id])
  await voidJournal(c, r.journal_id, u.id)
  const inn = r.direction === 'IN'
  const jid = await post(c, {
    voucher: r.receipt_no, date: r.rdate, branchId: r.branch_id, module: 'RECEIPT', type: r.origin, refTable: 'receipts', refId: id, userId: u.id, reference: r.trx_no,
    narration: [`${inn ? 'Received from' : 'Paid back to'} ${r.client_name}`, r.note].filter(Boolean).join(', '),
  }, [
    { e: 'ACCOUNT', id: r.account_id, dr: inn ? r.amount : 0, cr: inn ? 0 : r.amount },
    { e: 'CLIENT', id: r.client_id, dr: inn ? 0 : r.amount, cr: inn ? r.amount : 0 },
  ])
  await c.query('update receipts set journal_id=$2 where id=$1', [id, jid])
}

/** Money given back is first matched to the client's unpaid refunds, those in `first` before the others. */
export async function settleRefunds(c: Db, clientId: number, receiptId: number, amount: number, date: string, first: number[] = []) {
  let left = amount
  for (const s of await rows(c, `select id, refund_unpaid from v_sales where client_id=$1 and category='REFUND' and refund_unpaid>0 order by array_position($2::bigint[], id) nulls last, sale_date, id`, [clientId, first])) {
    if (left <= 0) break
    const n = r2(Math.min(left, s.refund_unpaid))
    await c.query(`insert into allocations (sale_id, source, source_id, amount, adate) values ($1,'RECEIPT',$2,$3,$4)`, [s.id, receiptId, n, date])
    left = r2(left - n)
  }
}

export type ReceiptEdit = { date: string; method: 'CASH' | 'BANK'; account_id: number | null; amount: number; trx_no: string; note: string; currency?: string; fx_rate?: number; fx_amount?: number }
/** Correct a receipt: it keeps its number and stays on the same invoices, as far as the new amount reaches. */
export async function editReceipt(c: Db, u: User, id: number, b: ReceiptEdit) {
  const old = await one(c, 'select * from receipts where id=$1 and deleted_at is null for update', [id])
  if (!old) throw new AppError(404, 'Receipt was not found')
  const acc = await useAccount(c, u, b.account_id, b.method, old.branch_id)
  const fx = foreign(b, b.amount)
  const on = (await rows(c, `select sale_id from allocations where source='RECEIPT' and source_id=$1 order by id`, [id])).map(a => a.sale_id as number)
  await c.query(`delete from allocations where source='RECEIPT' and source_id=$1`, [id])
  // a check that was done for other figures no longer counts
  const same = old.amount === b.amount && old.account_id === acc.id && old.trx_no === b.trx_no
  await c.query(`update receipts set rdate=$2, method=$3, account_id=$4, amount=$5, currency=$6, fx_rate=$7, fx_amount=$8, trx_no=$9, note=$10, updated_at=now(),
      verify_status=case when $11 then verify_status else 'PENDING' end, verified_by=case when $11 then verified_by end, verified_at=case when $11 then verified_at end, verify_note=case when $11 then verify_note else '' end where id=$1`,
    [id, b.date, b.method, acc.id, b.amount, fx.currency, fx.fx_rate, fx.fx_amount, b.trx_no, b.note, same])
  await postReceipt(c, u, id)
  if (old.direction === 'OUT') await settleRefunds(c, old.client_id, id, b.amount, b.date, on)
  else {
    const used = on.length ? await allocate(c, old.client_id, 'RECEIPT', id, b.amount, b.date, on) : 0
    if (used < b.amount && old.origin === 'COLLECTION') await allocate(c, old.client_id, 'RECEIPT', id, r2(b.amount - used), b.date)
  }
  await audit(c, u, 'UPDATE', 'receipt', id, `${old.receipt_no} edited, ${old.amount.toFixed(2)} to ${b.amount.toFixed(2)}`, { date: [old.rdate, b.date], amount: [old.amount, b.amount], account: [old.account_id, acc.id], reference: [old.trx_no, b.trx_no], note: [old.note, b.note] })
  return { receipt_no: old.receipt_no as string }
}

/** Put a credit against unpaid invoices: the given ones in order, otherwise the client's oldest first. Returns what was used. */
export async function allocate(c: Db, clientId: number, source: 'RECEIPT' | 'REFUND' | 'ADJUSTMENT', sourceId: number, amount: number, date: string, saleIds?: number[]) {
  await one(c, 'select id from clients where id=$1 for update', [clientId])
  const due = await rows(c, `select id, due from v_sales where client_id=$1 and category<>'REFUND' and op_status<>'VOIDED' and due > 0
    and ($2::bigint[] is null or id = any($2)) order by ${saleIds ? 'array_position($2::bigint[], id)' : 'sale_date, id'}`, [clientId, saleIds ?? null])
  let left = amount
  for (const s of due) {
    if (left <= 0) break
    const n = r2(Math.min(left, s.due))
    await c.query('insert into allocations (sale_id, source, source_id, amount, adate) values ($1,$2,$3,$4,$5)', [s.id, source, sourceId, n, date])
    left = r2(left - n)
  }
  return r2(amount - left)
}

/** Use everything the client has in credit (advances and unpaid refunds) on their unpaid invoices. */
export async function applyCredits(c: Db, clientId: number, date: string) {
  let used = 0
  for (const r of await rows(c, `select r.id, r.amount - coalesce((select sum(amount) from allocations where source='RECEIPT' and source_id=r.id),0) free
      from receipts r where r.client_id=$1 and r.direction='IN' and r.deleted_at is null order by r.id`, [clientId]))
    if (r.free > 0) used += await allocate(c, clientId, 'RECEIPT', r.id, r.free, date)
  for (const r of await rows(c, `select id, refund_unpaid free from v_sales where client_id=$1 and category='REFUND' and refund_unpaid > 0 order by id`, [clientId]))
    used += await allocate(c, clientId, 'REFUND', r.id, r.free, date)
  return r2(used)
}

export async function takeMoney(c: Db, u: User, m: Money, ctx: { date: string; branchId: number; clientId: number; saleIds: number[]; out?: boolean; total: number }) {
  if (r2(m.cash + m.bank) > ctx.total) throw bad(ctx.out ? 'The amount paid out is more than the passenger refund' : 'The amount received is more than the selling price')
  for (const [method, amount, accountId] of [['CASH', m.cash, m.cash_account_id], ['BANK', m.bank, m.bank_account_id]] as const) {
    if (amount <= 0) continue
    const r = await createReceipt(c, u, {
      date: ctx.date, branchId: ctx.branchId, clientId: ctx.clientId, direction: ctx.out ? 'OUT' : 'IN', origin: ctx.out ? 'REFUND' : 'SALE', method, accountId, amount,
      trx_no: method === 'BANK' ? m.trx_no : '', ...(method === 'BANK' ? { currency: m.currency, fx_rate: m.fx_rate, fx_amount: m.fx_amount } : {}),
    })
    if (ctx.out) await c.query(`insert into allocations (sale_id, source, source_id, amount, adate) values ($1,'RECEIPT',$2,$3,$4)`, [ctx.saleIds[0], r.id, amount, ctx.date])
    else await allocate(c, ctx.clientId, 'RECEIPT', r.id, amount, ctx.date, ctx.saleIds)
  }
}

export async function checkCredit(c: Db, clientId: number) {
  const cl = await one(c, 'select name, credit_limit, is_walkin from clients where id=$1', [clientId])
  if (cl!.credit_limit > 0) {
    const b = await balance(c, 'CLIENT', clientId)
    if (b > cl!.credit_limit) throw bad(`${cl!.name} would owe ${b.toFixed(2)}, above the credit limit of ${cl!.credit_limit.toFixed(2)}`)
  }
}

export async function deleteReceipt(c: Db, u: User, id: number) {
  const r = await one(c, 'select * from receipts where id=$1 and deleted_at is null for update', [id])
  if (!r) throw new AppError(404, 'Receipt was not found')
  await voidJournal(c, r.journal_id, u.id)
  await c.query(`delete from allocations where source='RECEIPT' and source_id=$1`, [id])
  await c.query('update receipts set deleted_at=now() where id=$1', [id])
  await audit(c, u, 'DELETE', 'receipt', id, `${r.receipt_no}, ${r.amount.toFixed(2)} deleted`)
  return r
}

export async function deleteSale(c: Db, u: User, id: number) {
  const s = await one(c, 'select * from sales where id=$1 and deleted_at is null for update', [id])
  if (!s) throw new AppError(404, 'Sale was not found')
  if (await one(c, `select 1 from allocations where source='REFUND' and source_id=$1`, [id])) throw bad('This refund was already used to settle other invoices. Remove those first.')
  // money taken on this invoice alone goes with it; collections spread over other invoices stay as client credit
  for (const r of await rows(c, `select r.id from receipts r where r.deleted_at is null and r.origin in ('SALE','REFUND')
      and exists (select 1 from allocations a where a.source='RECEIPT' and a.source_id=r.id and a.sale_id=$1)
      and not exists (select 1 from allocations a where a.source='RECEIPT' and a.source_id=r.id and a.sale_id<>$1)`, [id]))
    await deleteReceipt(c, u, r.id)
  await c.query('delete from allocations where sale_id=$1', [id])
  await voidJournal(c, s.journal_id, u.id)
  await c.query('update sales set deleted_at=now(), journal_id=null where id=$1', [id])
  if (s.gds_item_id) await c.query(`update gds_items set status='PENDING' where id=$1`, [s.gds_item_id])
  await audit(c, u, 'DELETE', 'sale', id, `${s.invoice_no}, ${s.passenger_name} deleted`, s)
}
