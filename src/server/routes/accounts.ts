import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { one, pool, rows, tx } from '../db.ts'
import { allocate } from '../engine.ts'
import { assertBranch, bad, dates, f, like, notFound, page, parse, route, scopeBranch, targetBranch, today, Where } from '../http.ts'
import { audit, head, nextNo, post, useAccount, voidJournal, type Line } from '../ledger.ts'

export default async function accounts(app: FastifyInstance) {
  // ---------- bill adjustment ----------
  route(app, 'GET', '/adjustments', 'adjust.view', async ({ user, q }) => {
    const d = dates(q)
    const w = new Where().add('x.deleted_at is null').when(scopeBranch(user, q), 'x.branch_id = ?').when(d.from, 'x.adate >= ?').when(d.to, 'x.adate <= ?').when(q.entity, 'x.entity = ?')
      .when(like(q.search), '(x.voucher_no ilike ? or x.note ilike ? or coalesce(c.name,v.name) ilike ?)')
    const from = `from adjustments x left join clients c on x.entity='CLIENT' and c.id=x.entity_id left join vendors v on x.entity='VENDOR' and v.id=x.entity_id left join users u on u.id=x.created_by join branches b on b.id=x.branch_id ${w}`
    return {
      rows: await rows(pool, `select x.*, coalesce(c.name, v.name) entity_name, u.name created_by_name, b.name branch_name ${from} order by x.id desc ${page(q)}`, w.args),
      total: (await one(pool, `select count(*)::int n ${from}`, w.args))!.n,
      summary: await one(pool, `select count(*)::int total, count(*) filter (where x.entity='CLIENT')::int clients, count(*) filter (where x.entity='VENDOR')::int vendors, coalesce(sum(x.amount),0) amount ${from}`, w.args),
    }
  })
  route(app, 'POST', '/adjustments', 'adjust.manage', async ({ user, body }) => tx(async c => {
    const b = parse(z.object({ entity: z.enum(['CLIENT', 'VENDOR']), client_id: f.idOpt, vendor_id: f.idOpt, direction: z.enum(['DECREASE', 'INCREASE']), amount: f.amount, date: f.date, counter_account_id: f.idOpt, note: f.text(250), branch_id: f.idOpt }), body)
    if (b.date > (await today(c))) throw bad('The date cannot be in the future')
    const br = await targetBranch(c, user, b.branch_id)
    const id = b.entity === 'CLIENT' ? b.client_id : b.vendor_id
    const who = id && await one(c, b.entity === 'CLIENT' ? 'select name, branch_id from clients where id=$1 and deleted_at is null' : 'select name from vendors where id=$1', [id])
    if (!who) throw bad(b.entity === 'CLIENT' ? 'Choose the client' : 'Choose the vendor')
    if (b.entity === 'CLIENT') assertBranch(user, who.branch_id)
    const counter: Line = b.counter_account_id ? { e: 'ACCOUNT', id: (await useAccount(c, user, b.counter_account_id)).id } : { e: 'HEAD', id: await head(c, 'ADJUSTMENT') }
    // decreasing a client's bill credits the client; decreasing what we owe a vendor debits the vendor
    const creditParty = (b.entity === 'CLIENT') === (b.direction === 'DECREASE')
    const no = await nextNo(c, 'ADJ')
    const r = await one(c, 'insert into adjustments (voucher_no, adate, branch_id, entity, entity_id, direction, amount, counter_account_id, note, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id', [no, b.date, br, b.entity, id, b.direction, b.amount, b.counter_account_id, b.note, user.id])
    const j = await post(c, { voucher: no, date: b.date, branchId: br, module: 'ADJUSTMENT', type: b.direction, refTable: 'adjustments', refId: r!.id, narration: ['Bill adjustment', who.name, b.note].filter(Boolean).join(', '), userId: user.id }, [
      { e: b.entity, id: id!, dr: creditParty ? 0 : b.amount, cr: creditParty ? b.amount : 0 }, { ...counter, dr: creditParty ? b.amount : 0, cr: creditParty ? 0 : b.amount }])
    await c.query('update adjustments set journal_id=$2 where id=$1', [r!.id, j])
    if (b.entity === 'CLIENT' && b.direction === 'DECREASE') await allocate(c, id!, 'ADJUSTMENT', r!.id, b.amount, b.date)
    await audit(c, user, 'CREATE', 'adjustment', r!.id, `${no}, ${who.name}, ${b.direction.toLowerCase()} ${b.amount.toFixed(2)}`)
    return { id: r!.id, voucher_no: no }
  }))
  route(app, 'DELETE', '/adjustments/:id', 'adjust.manage', async ({ user, id }) => tx(async c => {
    const r = await one(c, 'select * from adjustments where id=$1 and deleted_at is null for update', [id])
    if (!r) throw notFound('Adjustment')
    assertBranch(user, r.branch_id)
    await voidJournal(c, r.journal_id, user.id)
    await c.query(`delete from allocations where source='ADJUSTMENT' and source_id=$1`, [id])
    await c.query('update adjustments set deleted_at=now() where id=$1', [id])
    await audit(c, user, 'DELETE', 'adjustment', id, `${r.voucher_no} deleted`, r)
  }))
  route(app, 'GET', '/unsettled/:id', 'adjust.view', async ({ user, id }) => ({
    rows: await rows(pool, `select id, invoice_no, sale_date, passenger_name, ticket_no, sell, paid, due from v_sales where client_id=$1 and due>0 and ($2::int is null or branch_id=$2) order by sale_date, id`, [id, user.all_branches ? null : user.branch_id]),
  }))

  // ---------- transfers between accounts (entered through the cashbook rules) ----------
  route(app, 'GET', '/transfers', 'transfer.view', async ({ user, q }) => {
    const d = dates(q)
    const w = new Where().add('e.deleted_at is null and e.to_account_id is not null').when(scopeBranch(user, q), 'e.branch_id = ?').when(d.from, 'e.edate >= ?').when(d.to, 'e.edate <= ?').when(like(q.search), '(e.voucher_no ilike ? or a.name ilike ? or t.name ilike ? or e.trx_no ilike ?)')
    const from = `from cash_entries e join accounts a on a.id=e.account_id join accounts t on t.id=e.to_account_id join branches b on b.id=e.branch_id left join users u on u.id=e.created_by ${w}`
    return { rows: await rows(pool, `select e.*, a.name from_name, t.name to_name, b.name branch_name, u.name created_by_name ${from} order by e.id desc ${page(q)}`, w.args), total: (await one(pool, `select count(*)::int n ${from}`, w.args))!.n }
  })
  route(app, 'POST', '/transfers', 'transfer.manage', async ({ user, body }) => tx(async c => {
    const { createEntry } = await import('./cashbook.ts')
    const a = await one(c, 'select kind from accounts where id=$1', [Number((body as any)?.account_id) || 0]), t = await one(c, 'select kind from accounts where id=$1', [Number((body as any)?.to_account_id) || 0])
    if (!a || !t) throw bad('Choose both accounts')
    const type = a.kind === 'CASH' ? (t.kind === 'CASH' ? 'DRAWER_TRANSFER' : 'BANK_DEPOSIT') : t.kind === 'CASH' ? 'BANK_WITHDRAWAL' : 'BANK_TRANSFER'
    return createEntry(c, user, { ...(body as object), type })
  }))

  // ---------- verification of money received ----------
  route(app, 'GET', '/verification', 'verify.view', async ({ user, q }) => {
    const d = dates(q)
    const w = new Where().add('r.deleted_at is null').when(scopeBranch(user, q), 'r.branch_id = ?').when(d.from, 'r.rdate >= ?').when(d.to, 'r.rdate <= ?').when(q.status, 'r.verify_status = ?').when(q.method, 'r.method = ?').when(Number(q.account) || null, 'r.account_id = ?')
      .when(like(q.search), '(r.receipt_no ilike ? or c.name ilike ? or r.trx_no ilike ?)')
    const from = `from receipts r join clients c on c.id=r.client_id join accounts a on a.id=r.account_id join branches b on b.id=r.branch_id left join users u on u.id=r.created_by left join users v on v.id=r.verified_by ${w}`
    return {
      rows: await rows(pool, `select r.*, c.name client_name, a.name account_name, b.name branch_name, u.name created_by_name, v.name verified_by_name,
        (select string_agg(s.invoice_no, ', ' order by s.id) from allocations al join sales s on s.id=al.sale_id where al.source='RECEIPT' and al.source_id=r.id) invoices ${from} order by r.id desc ${page(q)}`, w.args),
      total: (await one(pool, `select count(*)::int n ${from}`, w.args))!.n,
      summary: await one(pool, `select count(*) filter (where r.verify_status='PENDING')::int pending, coalesce(sum(r.amount) filter (where r.verify_status='PENDING'),0) pending_amount, count(*) filter (where r.verify_status='VERIFIED')::int verified, count(*) filter (where r.verify_status='REJECTED')::int rejected ${from}`, w.args),
    }
  })
  route(app, 'POST', '/verification', 'verify.manage', async ({ user, body }) => tx(async c => {
    const b = parse(z.object({ ids: z.array(f.id).min(1).max(500), status: z.enum(['VERIFIED', 'REJECTED', 'PENDING']), note: f.text(300) }), body)
    if (b.status === 'REJECTED' && !b.note) throw bad('Write why it is rejected')
    const r = await c.query(`update receipts set verify_status=$2, verify_note=$3, verified_by=case when $2='PENDING' then null else $4::int end, verified_at=case when $2='PENDING' then null else now() end
      where id = any($1) and deleted_at is null and ($5::int is null or branch_id=$5) returning receipt_no`, [b.ids, b.status, b.note, user.id, user.all_branches ? null : user.branch_id])
    if (!r.rowCount) throw notFound('Receipt')
    await audit(c, user, b.status, 'receipt', b.ids.join(','), `${r.rowCount} receipt(s) ${b.status.toLowerCase()}: ${r.rows.slice(0, 8).map(x => x.receipt_no).join(', ')}${b.note ? `, ${b.note}` : ''}`)
    return { count: r.rowCount }
  }))

  // ---------- airline debit and credit memos ----------
  const post_ = async (c: any, user: any, m: any) => {
    await voidJournal(c, m.journal_id, user.id)
    let j: number | null = null
    if (m.status === 'ACCEPTED') {
      const adm = m.kind === 'ADM'
      const other: Line = m.charge_client_id ? { e: 'CLIENT', id: m.charge_client_id } : { e: 'HEAD', id: await head(c, adm ? 'ADM_COST' : 'ACM_INCOME') }
      const v = await one(c, 'select name from vendors where id=$1', [m.vendor_id])
      j = await post(c, { voucher: m.voucher_no, date: m.mdate, branchId: m.branch_id, module: m.kind, refTable: 'memos', refId: m.id, reference: m.memo_no, narration: [`${m.kind} ${m.memo_no}`, v!.name, m.ticket_no, m.reason].filter(Boolean).join(', '), userId: user.id },
        [{ ...other, dr: adm ? m.amount : 0, cr: adm ? 0 : m.amount }, { e: 'VENDOR', id: m.vendor_id, dr: adm ? 0 : m.amount, cr: adm ? m.amount : 0 }])
    }
    await c.query('update memos set journal_id=$2, status=$3 where id=$1', [m.id, j, m.status])
  }
  route(app, 'GET', '/memos', 'memo.view', async ({ user, q }) => {
    const d = dates(q)
    const w = new Where().add('m.deleted_at is null').add('m.kind = ?', q.kind === 'ACM' ? 'ACM' : 'ADM').when(scopeBranch(user, q), 'm.branch_id = ?').when(d.from, 'm.mdate >= ?').when(d.to, 'm.mdate <= ?').when(q.status, 'm.status = ?')
      .when(like(q.search), '(m.memo_no ilike ? or m.voucher_no ilike ? or m.ticket_no ilike ? or v.name ilike ?)')
    const from = `from memos m join vendors v on v.id=m.vendor_id left join airlines a on a.id=m.airline_id left join clients c on c.id=m.charge_client_id join branches b on b.id=m.branch_id left join users u on u.id=m.created_by ${w}`
    return {
      rows: await rows(pool, `select m.*, v.name vendor_name, a.name airline_name, c.name client_name, b.name branch_name, u.name created_by_name ${from} order by m.id desc ${page(q)}`, w.args),
      total: (await one(pool, `select count(*)::int n ${from}`, w.args))!.n,
      summary: await one(pool, `select coalesce(sum(m.amount) filter (where m.status='ACCEPTED'),0) accepted, coalesce(sum(m.amount) filter (where m.status='DISPUTED'),0) disputed ${from}`, w.args),
    }
  })
  route(app, 'POST', '/memos', 'memo.manage', async ({ user, body }) => tx(async c => {
    const b = parse(z.object({ kind: z.enum(['ADM', 'ACM']), memo_no: f.req('Memo number', 40), date: f.date, vendor_id: f.idOpt, airline_id: f.idOpt, ticket_no: f.text(40), amount: f.amount, charge_client_id: f.idOpt, reason: f.text(300), status: z.enum(['ACCEPTED', 'DISPUTED']).default('ACCEPTED'), branch_id: f.idOpt }), body)
    if (!b.vendor_id) throw bad('Choose the agent / vendor')
    if (b.date > (await today(c))) throw bad('The date cannot be in the future')
    const br = await targetBranch(c, user, b.branch_id)
    if (b.charge_client_id) { const cl = await one(c, 'select branch_id from clients where id=$1 and deleted_at is null', [b.charge_client_id]); if (!cl) throw bad('Choose the client'); assertBranch(user, cl.branch_id) }
    const m = await one(c, `insert into memos (kind, voucher_no, memo_no, mdate, branch_id, vendor_id, airline_id, ticket_no, amount, charge_client_id, reason, status, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning *`,
      [b.kind, await nextNo(c, b.kind), b.memo_no, b.date, br, b.vendor_id, b.airline_id, b.ticket_no, b.amount, b.charge_client_id, b.reason, b.status, user.id])
    await post_(c, user, m)
    await audit(c, user, 'CREATE', 'memo', m!.id, `${b.kind} ${b.memo_no}, ${b.amount.toFixed(2)}`)
    return { id: m!.id }
  }))
  route(app, 'POST', '/memos/:id/status', 'memo.manage', async ({ user, id, body }) => tx(async c => {
    const b = parse(z.object({ status: z.enum(['ACCEPTED', 'DISPUTED', 'CANCELLED']) }), body)
    const m = await one(c, 'select * from memos where id=$1 and deleted_at is null for update', [id])
    if (!m) throw notFound('Memo')
    assertBranch(user, m.branch_id)
    await post_(c, user, { ...m, status: b.status })
    await audit(c, user, 'UPDATE', 'memo', id, `${m.kind} ${m.memo_no}: ${m.status} → ${b.status}`)
  }))
}
