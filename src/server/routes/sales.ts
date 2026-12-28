import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { one, pool, rows, tx } from '../db.ts'
import { allocate, applyCredits, checkCredit, createSale, deleteSale, repost, takeMoney, type SaleInput } from '../engine.ts'
import { assertBranch, bad, dates, f, like, notFound, page, parse, r2, route, scopeBranch, targetBranch, today, Where, type Ctx } from '../http.ts'
import { audit, filesOf, linkFiles, nextNo } from '../ledger.ts'
import { saleMessage } from '../notify.ts'
import { mapColumns, num, readSheet, toDate } from '../sheets.ts'

const CATEGORIES = ['TICKET', 'REISSUE', 'REFUND', 'VOID', 'BAGGAGE', 'EMD', 'SERVICE'] as const
const money = {
  cash: f.money, cash_account_id: f.idOpt, bank: f.money, bank_account_id: f.idOpt, trx_no: f.text(80),
  currency: f.text(3).optional(), fx_rate: z.coerce.number().min(0).max(1e6).optional(), fx_amount: f.money.optional(),
}
const base = {
  sale_date: f.date, vendor_id: f.idOpt, airline_id: f.idOpt, service_id: f.idOpt, pnr: f.text(20), gds_pnr: f.text(20), airline_pnr: f.text(20),
  flight_date: f.dateOpt, return_date: f.dateOpt, route: f.text(80), customer_type: z.enum(['WALK_IN', 'REGULAR']).default('WALK_IN'),
  client_id: f.idOpt, mobile: f.text(40), passport_no: f.text(30), remarks: f.text(1000), sales_by: f.idOpt, gds_item_id: f.idOpt, files: f.ids, branch_id: f.idOpt,
}
const saleSchema = z.object({
  category: z.enum(CATEGORIES), ...base, ticket_no: f.text(40), passenger_name: f.req('Passenger name', 160),
  pax_type: z.enum(['Adult', 'Child', 'Infant']).default('Adult'),
  sell: f.money, cost: f.money, base_fare: f.money, agent_refund: f.money, client_refund: f.money,
  baggage_qty: z.coerce.number().int().min(0).max(99).default(0), baggage_weight: f.text(40), baggage_status: z.enum(['', 'IN_PROCESS', 'COMPLETED', 'MAILED', 'REFUND']).default(''),
  baggage_handler: f.text(80), central_pay_date: f.dateOpt, baggage_remarks: f.text(300), void_original: f.bool, ...money,
})
const EMPTY = { gds_pnr: '', airline_pnr: '', service_id: null, passport_no: '', agent_refund: 0, client_refund: 0, baggage_qty: 0, baggage_weight: '', baggage_status: '', baggage_handler: '', central_pay_date: null, baggage_remarks: '', void_original: false }

async function checkDate(d: string) {
  if (d > (await today())) throw bad('The date cannot be in the future')
}

export function salesWhere({ user, q }: Pick<Ctx, 'user' | 'q'>) {
  const d = dates(q), s = like(q.search)
  return new Where()
    .when(scopeBranch(user, q), 's.branch_id = ?')
    .when(d.from, 's.sale_date >= ?').when(d.to, 's.sale_date <= ?')
    .when(q.category, 's.category = ?').when(Number(q.vendor) || null, 's.vendor_id = ?').when(Number(q.airline) || null, 's.airline_id = ?')
    .when(Number(q.staff) || null, 's.sales_by = ?').when(Number(q.client) || null, 's.client_id = ?').when(q.status, 's.pay_status = ?')
    .when(like(q.route), 's.route ilike ?')
    .when(q.no_umrah === '1' ? 1 : null, `coalesce(s.service_grp,'') <> 'UMRAH' and coalesce(s.vendor_name,'') not ilike '%umrah%' and ?::int = 1`)
    .when(s, '(s.ticket_no ilike ? or s.pnr ilike ? or s.gds_pnr ilike ? or s.passenger_name ilike ? or s.mobile ilike ? or s.invoice_no ilike ? or s.client_name ilike ?)')
}

export default async function sales(app: FastifyInstance) {
  route(app, 'GET', '/sales', 'sales.view', async c => {
    const w = salesWhere(c)
    const list = await rows(pool, `select s.*, (select count(*)::int from files x where x.entity='sale' and x.entity_id=s.id) attachments
      from v_sales s ${w} order by s.sale_date desc, s.id desc ${page(c.q)}`, w.args)
    const summary = await one(pool, `select count(*)::int total,
      coalesce(sum(sell) filter (where op_status<>'VOIDED'),0) sales, coalesce(sum(cost) filter (where op_status<>'VOIDED'),0) net_fare,
      coalesce(sum(profit) filter (where op_status<>'VOIDED'),0) profit,
      coalesce(sum(profit) filter (where category='REFUND'),0) refund_profit,
      coalesce(sum(cash_received),0) cash, coalesce(sum(bank_received),0) bank, coalesce(sum(due),0) due,
      count(*) filter (where category='TICKET' and op_status<>'VOIDED')::int tickets, count(*) filter (where category='REISSUE')::int reissues,
      count(*) filter (where category='REFUND')::int refunds, coalesce(sum(refund_cash),0) refund_cash, coalesce(sum(refund_bank),0) refund_bank,
      count(*) filter (where category='VOID' or op_status='VOIDED')::int voids, count(*) filter (where category='BAGGAGE')::int baggage
      from v_sales s ${w}`, w.args)
    return { rows: list, total: summary!.total, summary }
  })

  route(app, 'GET', '/sales/:id', ['sales.view', 'due.view'], async ({ user, id }) => {
    const s = await one(pool, 'select * from v_sales where id=$1', [id])
    if (!s) throw notFound('Sale')
    assertBranch(user, s.branch_id)
    const [branch, client, receipts, group, files] = await Promise.all([
      one(pool, 'select name, address, phone, email from branches where id=$1', [s.branch_id]),
      one(pool, 'select id, code, name, mobile, email, address, vat_no, cr_no, cr_name from clients where id=$1', [s.client_id]),
      rows(pool, `select r.id, r.receipt_no, r.rdate, r.method, r.direction, r.verify_status, a.name account_name, r.trx_no, r.currency, r.fx_amount, al.amount
        from allocations al join receipts r on r.id=al.source_id join accounts a on a.id=r.account_id where al.source='RECEIPT' and al.sale_id=$1 order by r.id`, [id]),
      s.group_no ? rows(pool, 'select id, invoice_no, passenger_name, ticket_no, pax_type, sell, cost, profit, paid, due from v_sales where group_no=$1 order by id', [s.group_no]) : [],
      filesOf(pool, 'sale', id),
    ])
    return { sale: s, branch, client, receipts, group, files }
  })

  // what is already known about a PNR or ticket, to fill the form
  route(app, 'GET', '/sales-lookup', 'sales.create', async ({ user, q }) => {
    const key = (q.key ?? '').trim()
    if (key.length < 4) return { gds: [], sales: [] }
    const br = scopeBranch(user, q)
    return {
      gds: await rows(pool, `select g.*, a.id airline_id from gds_items g left join airlines a on a.code=g.airline_code
        where g.status='PENDING' and (upper(g.pnr)=upper($1) or g.ticket_no=$1) and ($2::int is null or g.branch_id=$2) order by g.id limit 20`, [key, br]),
      sales: await rows(pool, `select id, invoice_no, category, vendor_id, airline_id, pnr, ticket_no, flight_date, route, customer_type, client_id, client_name, passenger_name, mobile, sell, cost
        from v_sales where (upper(pnr)=upper($1) or ticket_no=$1) and op_status<>'VOIDED' and ($2::int is null or branch_id=$2) order by id desc limit 20`, [key, br]),
    }
  })

  route(app, 'POST', '/sales', 'sales.create', async ({ user, body }) => {
    const b = parse(saleSchema, body)
    await checkDate(b.sale_date)
    return tx(async c => {
      const br = await targetBranch(c, user, b.branch_id)
      const s = await createSale(c, user, br, b as SaleInput, b.files)
      const refund = b.category === 'REFUND'
      await takeMoney(c, user, b, { date: b.sale_date, branchId: br, clientId: s.client_id, saleIds: [s.id], out: refund, total: refund ? b.client_refund : b.sell })
      if (b.category === 'VOID' && b.void_original) await applyCredits(c, s.client_id, b.sale_date)
      if (!refund) await checkCredit(c, s.client_id)
      await saleMessage(c, user, s.id)
      return s
    })
  })

  route(app, 'POST', '/sales/bulk', 'sales.create', async ({ user, body }) => {
    const b = parse(z.object({
      ...base, client_name: f.text(160), ...money,
      passengers: z.array(z.object({ passenger_name: f.req('Passenger name', 160), ticket_no: f.req('Ticket number', 40), pax_type: z.enum(['Adult', 'Child', 'Infant']).default('Adult'), sell: f.amount, cost: f.money, base_fare: f.money, gds_item_id: f.idOpt })).min(1, 'Add at least one passenger').max(60),
    }), body)
    await checkDate(b.sale_date)
    return tx(async c => {
      const br = await targetBranch(c, user, b.branch_id)
      const group = await nextNo(c, 'GRP', 5)
      const made: { id: number; invoice_no: string; client_id: number }[] = []
      let clientId = b.client_id, type = b.customer_type
      if (type === 'WALK_IN') {
        const { walkinClient } = await import('../engine.ts')
        clientId = await walkinClient(c, user, br, b.client_name || b.passengers[0].passenger_name, b.mobile)
      }
      for (const p of b.passengers)
        made.push(await createSale(c, user, br, { ...b, ...EMPTY, ...p, category: 'TICKET', customer_type: 'REGULAR', client_id: clientId, group_no: group } as SaleInput))
      if (type === 'WALK_IN') await c.query(`update sales set customer_type='WALK_IN' where group_no=$1`, [group])
      await takeMoney(c, user, b, { date: b.sale_date, branchId: br, clientId: clientId!, saleIds: made.map(m => m.id), total: r2(b.passengers.reduce((s, p) => s + p.sell, 0)) })
      await linkFiles(c, user, b.files, 'sale', made[0].id)
      await checkCredit(c, clientId!)
      await saleMessage(c, user, made[0].id)
      return { group_no: group, sales: made }
    })
  })

  route(app, 'PUT', '/sales/:id', 'sales.edit', async ({ user, body, id }) => {
    const b = parse(saleSchema, body)
    await checkDate(b.sale_date)
    return tx(async c => {
      const old = await one(c, 'select * from sales where id=$1 and deleted_at is null for update', [id])
      if (!old) throw notFound('Sale')
      assertBranch(user, old.branch_id)
      if (old.op_status === 'VOIDED') throw bad('A voided ticket cannot be edited')
      const v = await one(c, 'select paid, refund_cash+refund_bank+refund_applied refund_paid from v_sales where id=$1', [id])
      if (old.category === 'REFUND' ? b.client_refund < v!.refund_paid : b.sell < v!.paid) throw bad(`${(old.category === 'REFUND' ? v!.refund_paid : v!.paid).toFixed(2)} is already settled on this entry, so the amount cannot go below that`)
      if (!b.vendor_id && (old.category !== 'SERVICE' || b.cost > 0)) throw bad('Choose the agent / vendor')
      let client = old.client_id
      if (b.customer_type === 'REGULAR' && b.client_id && b.client_id !== old.client_id) {
        if (v!.paid > 0 || v!.refund_paid > 0) throw bad('Money is already recorded on this entry, so its client cannot be changed')
        const cl = await one(c, 'select branch_id from clients where id=$1 and deleted_at is null', [b.client_id])
        if (!cl) throw bad('Choose the client')
        assertBranch(user, cl.branch_id)
        client = b.client_id
      }
      const refund = old.category === 'REFUND'
      await c.query(`update sales set sale_date=$2, vendor_id=$3, airline_id=$4, service_id=$5, pnr=$6, gds_pnr=$7, airline_pnr=$8, ticket_no=$9, flight_date=$10,
          return_date=$11, route=$12, customer_type=$13, client_id=$14, passenger_name=$15, mobile=$16, pax_type=$17, passport_no=$18, sell=$19, cost=$20, base_fare=$21,
          agent_refund=$22, client_refund=$23, baggage_qty=$24, baggage_weight=$25, baggage_status=$26, baggage_handler=$27, central_pay_date=$28, baggage_remarks=$29,
          remarks=$30, updated_at=now() where id=$1`,
        [id, b.sale_date, b.vendor_id, b.airline_id ?? old.airline_id, b.service_id ?? old.service_id, b.pnr.toUpperCase(), b.gds_pnr.toUpperCase(), b.airline_pnr.toUpperCase(), b.ticket_no,
          b.flight_date, b.return_date, b.route.toUpperCase(), b.customer_type, client, b.passenger_name, b.mobile, b.pax_type, b.passport_no,
          refund ? 0 : b.sell, refund ? 0 : b.cost, refund ? 0 : b.base_fare, refund ? b.agent_refund : 0, refund ? b.client_refund : 0,
          b.baggage_qty, b.baggage_weight, b.baggage_status || old.baggage_status, b.baggage_handler, b.central_pay_date, b.baggage_remarks, b.remarks])
      await repost(c, user, id)
      await linkFiles(c, user, b.files, 'sale', id)
      await checkCredit(c, client)
      const now = await one(c, 'select * from sales where id=$1', [id])
      const changed = Object.fromEntries(Object.keys(now).filter(k => !['updated_at', 'journal_id'].includes(k) && JSON.stringify(now[k]) !== JSON.stringify(old[k])).map(k => [k, [old[k], now[k]]]))
      await audit(c, user, 'UPDATE', 'sale', id, `${old.invoice_no} edited`, changed)
    })
  })

  route(app, 'DELETE', '/sales/:id', 'sales.delete', async ({ user, id }) => tx(async c => {
    const s = await one(c, 'select branch_id from sales where id=$1 and deleted_at is null', [id])
    if (!s) throw notFound('Sale')
    assertBranch(user, s.branch_id)
    await deleteSale(c, user, id)
  }))

  route(app, 'POST', '/sales/:id/baggage-status', 'sales.edit', async ({ user, id, body }) => tx(async c => {
    const b = parse(z.object({ status: z.enum(['IN_PROCESS', 'COMPLETED', 'MAILED', 'REFUND']) }), body)
    const s = await one(c, `select * from sales where id=$1 and category='BAGGAGE' and deleted_at is null`, [id])
    if (!s) throw notFound('Baggage entry')
    assertBranch(user, s.branch_id)
    await c.query('update sales set baggage_status=$2, op_status=$2, updated_at=now() where id=$1', [id, b.status])
    await audit(c, user, 'UPDATE', 'sale', id, `${s.invoice_no} baggage ${s.baggage_status} → ${b.status}`)
  }))

  // ---------- due sales from Excel ----------
  const COLS = {
    sale_date: /^(sales? |issue )?date$|^date of issue/i, ticket_no: /ticket|emd|document/i, pnr: /^(gds )?pnr|locator|booking ref/i, passenger_name: /passenger|pax|^name/i,
    airline: /airline|carrier/i, vendor: /agent|vendor|supplier|portal/i, route: /route|sector/i, flight_date: /flight|travel|journey|departure/i,
    sell: /sell|sales? (price|amount)|client price|^price|^amount|total fare/i, cost: /cost|net|purchase/i,
  }
  route(app, 'POST', '/sales-import/preview', 'sales.create', async ({ req }) => {
    const file = await req.file()
    if (!file) throw bad('Choose a file')
    const sheet = await readSheet(await file.toBuffer(), file.filename)
    const m = mapColumns(sheet, COLS)
    for (const k of ['ticket_no', 'passenger_name', 'sell', 'cost']) if (m.map[k] === undefined) throw bad(`No "${k.replace('_', ' ')}" column was found. Use the template for the column names.`)
    const airlines = await rows(pool, 'select id, code, numeric_code, name from airlines'), vendors = await rows(pool, 'select id, name from vendors where is_active')
    const cell = (r: any[], k: string) => (m.map[k] === undefined ? '' : r[m.map[k]] ?? '')
    const out = sheet.slice(m.row + 1, m.row + 1001).map(r => {
      const a = String(cell(r, 'airline')).trim().toUpperCase(), v = String(cell(r, 'vendor')).trim().toUpperCase(), t = String(cell(r, 'ticket_no')).trim()
      const airline = airlines.find(x => x.code === a.slice(0, 2) || x.name.toUpperCase() === a) ?? airlines.find(x => x.numeric_code && t.replace(/\D/g, '').length === 13 && t.startsWith(x.numeric_code))
      const vendor = vendors.find(x => x.name.toUpperCase() === v)
      const row = { sale_date: toDate(cell(r, 'sale_date') as any), ticket_no: t, pnr: String(cell(r, 'pnr')).trim(), passenger_name: String(cell(r, 'passenger_name')).trim(),
        airline_id: airline?.id ?? null, airline: airline?.code ?? a, vendor_id: vendor?.id ?? null, vendor: vendor?.name ?? v, route: String(cell(r, 'route')).trim(),
        flight_date: toDate(cell(r, 'flight_date') as any), sell: r2(num(cell(r, 'sell') as any)), cost: r2(num(cell(r, 'cost') as any)) }
      const problems = [!row.ticket_no && 'ticket no', !row.passenger_name && 'passenger', !row.airline_id && 'airline', row.sell <= 0 && 'selling price'].filter(Boolean)
      return { ...row, problem: problems.length ? `Missing: ${problems.join(', ')}` : '' }
    }).filter(r => r.ticket_no || r.passenger_name)
    return { rows: out, columns: Object.keys(m.map) }
  })
  route(app, 'POST', '/sales-import', 'sales.create', async ({ user, body }) => {
    const b = parse(z.object({
      client_id: f.id, vendor_id: f.idOpt, sale_date: f.date, branch_id: f.idOpt,
      rows: z.array(z.object({ sale_date: f.dateOpt, ticket_no: f.req('Ticket number', 40), pnr: f.text(20), passenger_name: f.req('Passenger name', 160), airline_id: f.id, vendor_id: f.idOpt, route: f.text(80), flight_date: f.dateOpt, sell: f.amount, cost: f.money })).min(1).max(1000),
    }), body)
    await checkDate(b.sale_date)
    const t = await today()
    return tx(async c => {
      const br = await targetBranch(c, user, b.branch_id)
      for (const r of b.rows) {
        const date = r.sale_date ?? b.sale_date
        if (date > t) throw bad(`Ticket ${r.ticket_no} has a date in the future`)
        await createSale(c, user, br, { ...EMPTY, ...r, category: 'TICKET', sale_date: date, vendor_id: r.vendor_id ?? b.vendor_id, pnr: r.pnr || '-', return_date: null, customer_type: 'REGULAR', client_id: b.client_id, mobile: '', pax_type: 'Adult', base_fare: 0, remarks: 'Imported from Excel', sales_by: null, gds_item_id: null } as SaleInput)
      }
      await checkCredit(c, b.client_id)
      return { count: b.rows.length }
    })
  })
}
export { allocate }
