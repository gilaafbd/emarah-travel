import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { one, pool, rows, tx } from '../db.ts'
import { assertBranch, bad, dates, f, notFound, page, parse, route, scopeBranch, today, Where } from '../http.ts'
import { audit, head, nextNo, post, useAccount, voidJournal } from '../ledger.ts'

// Incentive is earned on the base fare when it is entered, otherwise on the full cost.
const EARN = `round((case when s.base_fare>0 then s.base_fare else s.cost end) * p.pct / 100, 2)`
const JOIN = `plv_schemes p join airlines a on a.id=p.airline_id join v_sales s on s.airline_id=p.airline_id and s.category in ('TICKET','REISSUE') and s.op_status<>'VOIDED' and s.sale_date between p.start_date and p.end_date`

export default async function plv(app: FastifyInstance) {
  route(app, 'GET', '/plv/schemes', 'plv.view', async ({ q }) => ({
    rows: await rows(pool, `select p.*, a.name airline_name, a.code airline_code, u.name created_by_name from plv_schemes p join airlines a on a.id=p.airline_id left join users u on u.id=p.created_by
      where p.deleted_at is null and ($1='' or p.is_active=($1='active')) order by p.id desc`, [q.status ?? '']),
  }))
  const scheme = z.object({ airline_id: f.id, title: f.req('Scheme title', 120), pct: z.coerce.number().positive('Enter the percentage').max(100), start_date: f.date, end_date: f.date, is_active: f.bool.default(true), remarks: f.text(300) }).refine(b => b.end_date >= b.start_date, 'The end date is before the start date')
  route(app, 'POST', '/plv/schemes', 'plv.manage', async ({ user, body }) => tx(async c => {
    const b = parse(scheme, body)
    const r = await one(c, 'insert into plv_schemes (airline_id, title, pct, start_date, end_date, is_active, remarks, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id', [b.airline_id, b.title, b.pct, b.start_date, b.end_date, b.is_active, b.remarks, user.id])
    await audit(c, user, 'CREATE', 'plv', r!.id, `PLV scheme "${b.title}" ${b.pct}%`)
    return r
  }))
  route(app, 'PUT', '/plv/schemes/:id', 'plv.manage', async ({ user, body, id }) => tx(async c => {
    const b = parse(scheme, body)
    if (!(await c.query('update plv_schemes set airline_id=$2, title=$3, pct=$4, start_date=$5, end_date=$6, is_active=$7, remarks=$8 where id=$1 and deleted_at is null', [id, b.airline_id, b.title, b.pct, b.start_date, b.end_date, b.is_active, b.remarks])).rowCount) throw notFound('Scheme')
    await audit(c, user, 'UPDATE', 'plv', id, `PLV scheme "${b.title}" changed`, b)
  }))

  route(app, 'GET', '/plv/receipts', 'plv.view', async ({ user, q }) => ({
    rows: await rows(pool, `select r.*, p.title, p.start_date, p.end_date, a.name airline_name, ac.name account_name, u.name created_by_name from plv_receipts r join plv_schemes p on p.id=r.scheme_id join airlines a on a.id=p.airline_id join accounts ac on ac.id=r.account_id left join users u on u.id=r.created_by
      where r.deleted_at is null and ($1::int is null or r.branch_id=$1) order by r.id desc`, [scopeBranch(user, q)]),
  }))
  route(app, 'POST', '/plv/receipts', 'plv.manage', async ({ user, body }) => tx(async c => {
    const b = parse(z.object({ scheme_id: f.id, date: f.date, account_id: f.idOpt, amount: f.amount, remarks: f.text(300) }), body)
    if (b.date > (await today(c))) throw bad('The date cannot be in the future')
    const p = await one(c, 'select p.title, a.name from plv_schemes p join airlines a on a.id=p.airline_id where p.id=$1 and p.deleted_at is null', [b.scheme_id])
    if (!p) throw bad('Choose the scheme')
    const acc = await useAccount(c, user, b.account_id)
    const no = await nextNo(c, 'PLV')
    const r = await one(c, 'insert into plv_receipts (voucher_no, scheme_id, pdate, account_id, amount, remarks, branch_id, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id', [no, b.scheme_id, b.date, acc.id, b.amount, b.remarks, acc.branch_id, user.id])
    const j = await post(c, { voucher: no, date: b.date, branchId: acc.branch_id, module: 'PLV', refTable: 'plv_receipts', refId: r!.id, narration: `PLV received, ${p.name}, ${p.title}`, userId: user.id }, [{ e: 'ACCOUNT', id: acc.id, dr: b.amount }, { e: 'HEAD', id: await head(c, 'PLV_INCOME'), cr: b.amount }])
    await c.query('update plv_receipts set journal_id=$2 where id=$1', [r!.id, j])
    await audit(c, user, 'CREATE', 'plv', r!.id, `PLV receipt ${no}, ${b.amount.toFixed(2)}`)
    return { voucher_no: no }
  }))
  route(app, 'DELETE', '/plv/receipts/:id', 'plv.manage', async ({ user, id }) => tx(async c => {
    const r = await one(c, 'select * from plv_receipts where id=$1 and deleted_at is null', [id])
    if (!r) throw notFound('Receipt')
    assertBranch(user, r.branch_id)
    await voidJournal(c, r.journal_id, user.id)
    await c.query('update plv_receipts set deleted_at=now() where id=$1', [id])
    await audit(c, user, 'DELETE', 'plv', id, `PLV receipt ${r.voucher_no} deleted`)
  }))

  route(app, 'GET', '/plv/report', 'plv.view', async ({ user, q }) => ({
    rows: await rows(pool, `select p.id, a.name airline_name, p.title, p.pct, p.start_date, p.end_date, count(s.id)::int tickets, coalesce(sum(s.sell),0) sales, coalesce(sum(s.cost),0) purchase, coalesce(sum(${EARN}),0) expected,
        coalesce(sum(s.cost),0) - coalesce(sum(${EARN}),0) net_cost, coalesce((select sum(amount) from plv_receipts r where r.scheme_id=p.id and r.deleted_at is null),0) received
      from plv_schemes p join airlines a on a.id=p.airline_id left join v_sales s on s.airline_id=p.airline_id and s.category in ('TICKET','REISSUE') and s.op_status<>'VOIDED' and s.sale_date between p.start_date and p.end_date and ($1::int is null or s.branch_id=$1)
      where p.deleted_at is null group by p.id, a.name order by p.id desc`, [scopeBranch(user, q)]),
  }))
  route(app, 'GET', '/plv/tickets', 'plv.view', async ({ user, q }) => {
    const d = dates(q)
    const w = new Where().add('p.deleted_at is null').when(scopeBranch(user, q), 's.branch_id = ?').when(Number(q.airline) || null, 's.airline_id = ?').when(Number(q.vendor) || null, 's.vendor_id = ?').when(d.from, 's.sale_date >= ?').when(d.to, 's.sale_date <= ?')
    return {
      rows: await rows(pool, `select s.id, s.invoice_no, s.ticket_no, s.sale_date, s.flight_date, s.passenger_name, s.pnr, s.route, s.client_name, s.vendor_name, s.sell, s.cost, s.profit, p.title, p.pct, ${EARN} expected, s.cost-${EARN} net_cost from ${JOIN} ${w} order by s.sale_date desc, s.id desc ${page(q)}`, w.args),
      ...(await one(pool, `select count(*)::int total, json_build_object('sell',coalesce(sum(s.sell),0),'cost',coalesce(sum(s.cost),0),'expected',coalesce(sum(${EARN}),0),'profit',coalesce(sum(s.profit),0)) summary from ${JOIN} ${w}`, w.args)),
    }
  })
  route(app, 'GET', '/plv/branches', 'plv.view', async ({ user, q }) => {
    const d = dates(q)
    const w = new Where().add('p.deleted_at is null').when(scopeBranch(user, q), 's.branch_id = ?').when(Number(q.airline) || null, 's.airline_id = ?').when(Number(q.vendor) || null, 's.vendor_id = ?').when(d.from, 's.sale_date >= ?').when(d.to, 's.sale_date <= ?')
    return { rows: await rows(pool, `select s.branch_name, count(distinct p.id)::int schemes, count(*)::int tickets, sum(s.cost) cost, sum(${EARN}) expected, sum(s.cost)-sum(${EARN}) net_cost from ${JOIN} ${w} group by 1 order by cost desc`, w.args) }
  })
}
