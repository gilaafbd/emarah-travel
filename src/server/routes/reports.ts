import type { FastifyInstance } from 'fastify'
import { one, pool, rows, tx } from '../db.ts'
import { bad, dates, like, page, r2, route, scopeBranch, today, Where } from '../http.ts'
import { balance } from '../ledger.ts'
import { createEntry } from './cashbook.ts'
import { getClient } from './clients.ts'

const GROUPS: [string, string][] = [['TICKET', 'Ticket sales and profit'], ['GENERAL', 'General services'], ['CARGO', 'Cargo'], ['UMRAH', 'Umrah and Hajj'], ['INVESTOR', 'Investor services'], ['FOOD', 'Food and catering'], ['BUILDING', 'Building']]

// a ticket counts as sold on credit when it was not fully paid at the counter
const DUE = `(select s.*, s.sell - coalesce((select sum(al.amount) from allocations al join receipts r on r.id=al.source_id and r.origin='SALE' where al.source='RECEIPT' and al.sale_id=s.id),0) due_amount
  from v_sales s where s.category<>'REFUND' and s.op_status<>'VOIDED')`

export default async function reports(app: FastifyInstance) {
  /** Profit and loss, one column per branch, straight from the ledger. */
  route(app, 'GET', '/reports/overall', 'reports.view', async ({ user, q }) => {
    const br = scopeBranch(user, q), d = dates(q), t = await today()
    const from = d.from ?? `${t.slice(0, 8)}01`, to = d.to ?? t
    const data = await rows(pool, `select h.id, h.name, h.kind, h.grp, h.sort, l.branch_id, sum(case when h.kind='INCOME' then l.credit-l.debit else l.debit-l.credit end) n
      from v_ledger l join heads h on h.id=l.entity_id where l.entity='HEAD' and h.kind in ('INCOME','COST','EXPENSE') and l.jdate between $1 and $2 and ($3::int is null or l.branch_id=$3) group by h.id, l.branch_id order by h.sort, h.name`, [from, to, br])
    const branches = await rows(pool, 'select id, name from branches where ($1::int is null or id=$1) order by id', [br])
    const lines = (grp: string, kind: string) => {
      const m = new Map<number, any>()
      for (const r of data.filter(r => r.grp === grp && r.kind === kind)) {
        const x = m.get(r.id) ?? { name: r.name, by: {}, total: 0 }
        x.by[r.branch_id] = r2((x.by[r.branch_id] ?? 0) + r.n); x.total = r2(x.total + r.n); m.set(r.id, x)
      }
      return [...m.values()]
    }
    const sum = (a: any[], b: any[] = []) => {
      const by: Record<number, number> = {}
      for (const x of branches) by[x.id] = r2(a.reduce((s, l) => s + (l.by[x.id] ?? 0), 0) - b.reduce((s, l) => s + (l.by[x.id] ?? 0), 0))
      return { by, total: r2(Object.values(by).reduce((s, n) => s + n, 0)) }
    }
    const groups = GROUPS.map(([key, title]) => { const income = lines(key, 'INCOME'), cost = lines(key, 'COST'); return { key, title, income, cost, sales: sum(income), costs: sum(cost), profit: sum(income, cost) } })
    const expenses = lines('OPERATING', 'EXPENSE')
    const gross = sum(groups.map(g => g.profit)), exp = sum(expenses)
    return { from, to, branches, groups, expenses, gross, expense_total: exp, net: sum([gross], [exp]) }
  })

  route(app, 'GET', '/reports/sales-statement', 'reports.view', async ({ user, q }) => {
    const d = dates(q), t = await today()
    const by = ({ day: 'sale_date::text', airline: `coalesce(airline_name, service_name, '-')`, vendor: `coalesce(vendor_name,'-')`, staff: 'sales_by_name', route: `coalesce(nullif(route,''),'-')`, category: 'category', branch: 'branch_name' } as Record<string, string>)[q.by] ?? 'sale_date::text'
    return { rows: await rows(pool, `select ${by} label, count(*) filter (where category in ('TICKET','REISSUE'))::int tickets, count(*)::int entries, coalesce(sum(sell),0) sales, coalesce(sum(cost),0) cost, coalesce(sum(profit),0) profit, coalesce(sum(paid),0) received, coalesce(sum(due),0) due
      from v_sales where op_status<>'VOIDED' and sale_date between $1 and $2 and ($3::int is null or branch_id=$3) group by 1 order by ${by.startsWith('sale_date') ? '1' : 'sales desc'}`, [d.from ?? `${t.slice(0, 8)}01`, d.to ?? t, scopeBranch(user, q)]) }
  })

  route(app, 'GET', '/reports/ledger', 'reports.view', async ({ user, q }) => {
    const br = scopeBranch(user, q), d = dates(q), t = await today()
    const from = d.from ?? t, to = d.to ?? t
    const ent = ({ CLIENT: 'CLIENT', VENDOR: 'VENDOR', HEAD: 'HEAD', ACCOUNT: 'ACCOUNT' } as Record<string, any>)[q.entity] ?? null, eid = Number(q.entity_id) || null
    const w = new Where().add('l.jdate between ? and ?', from, to).when(br, 'l.branch_id = ?').when(ent, 'l.entity = ?').when(eid, 'l.entity_id = ?').when(like(q.search), '(l.voucher_no ilike ? or l.narration ilike ?)')
    const list = await rows(pool, `select l.line_id id, l.jdate, l.voucher_no, l.module, l.entity, l.narration, l.reference_no, l.debit, l.credit, coalesce(c.name, v.name, h.name, a.name) entity_name, b.name branch_name
      from v_ledger l left join clients c on l.entity='CLIENT' and c.id=l.entity_id left join vendors v on l.entity='VENDOR' and v.id=l.entity_id left join heads h on l.entity='HEAD' and h.id=l.entity_id left join accounts a on l.entity='ACCOUNT' and a.id=l.entity_id join branches b on b.id=l.branch_id
      ${w} order by l.jdate, l.journal_id, l.line_id limit 5000`, w.args)
    const opening = ent && eid && !q.search ? await balance(pool, ent, eid, from, br) : 0
    let bal = opening
    for (const r of list) r.balance = bal = r2(bal + r.debit - r.credit)
    return { from, to, opening, closing: bal, rows: list, total_debit: r2(list.reduce((s, r) => s + r.debit, 0)), total_credit: r2(list.reduce((s, r) => s + r.credit, 0)), limited: list.length === 5000 }
  })

  route(app, 'GET', '/reports/client-statement', 'reports.view', async ({ user, q }) => {
    const id = Number(q.client)
    if (!id) throw bad('Choose the client')
    const client = await getClient(pool, user, id)
    const d = dates(q), t = await today()
    const from = d.from ?? `${t.slice(0, 8)}01`, to = d.to ?? t
    const opening = await balance(pool, 'CLIENT', id, from)
    const list = await rows(pool, `select l.line_id id, l.jdate, l.voucher_no, l.module, l.txn_type, l.narration, l.debit, l.credit, s.ticket_no, s.pnr, s.route, s.passenger_name, s.id sale_id
      from v_ledger l left join sales s on l.ref_table='sales' and s.id=l.ref_id where l.entity='CLIENT' and l.entity_id=$1 and l.jdate between $2 and $3 order by l.jdate, l.journal_id, l.line_id`, [id, from, to])
    let bal = opening
    for (const r of list) r.balance = bal = r2(bal + r.debit - r.credit)
    const s = q.search?.trim().toUpperCase()
    return { client, from, to, opening, closing: bal, total_debit: r2(list.reduce((n, r) => n + r.debit, 0)), total_credit: r2(list.reduce((n, r) => n + r.credit, 0)),
      rows: s ? list.filter(r => [r.voucher_no, r.ticket_no, r.pnr, r.passenger_name, r.narration].some(v => v?.toUpperCase().includes(s))) : list }
  })

  // ---------- due collection ----------
  route(app, 'GET', '/due', 'due.view', async ({ user, q }) => {
    const d = dates(q)
    const w = new Where().add('x.due_amount > 0').when(scopeBranch(user, q), 'x.branch_id = ?').when(d.from, 'x.sale_date >= ?').when(d.to, 'x.sale_date <= ?').when(q.type, 'x.customer_type = ?').when(q.open === '1' ? 0 : null, 'x.due > ?').when(Number(q.client) || null, 'x.client_id = ?').when(Number(q.staff) || null, 'x.sales_by = ?')
      .when(like(q.search), '(x.client_name ilike ? or x.sales_by_name ilike ? or x.ticket_no ilike ? or x.pnr ilike ? or x.passenger_name ilike ?)')
    const summary = await one(pool, `select count(*)::int tickets, coalesce(sum(due_amount),0) due_amount, coalesce(sum(due_amount-due),0) collected, coalesce(sum(due),0) due, count(*) filter (where due<=0)::int paid_full, count(*) filter (where due>0 and due<due_amount)::int partial, count(*) filter (where due>=due_amount)::int unpaid from ${DUE} x ${w}`, w.args)
    const sums = `count(*)::int tickets, sum(due_amount) due_amount, sum(due_amount-due) collected, sum(due) due`
    let list: any[], total: number
    if (q.tab === 'aging') {
      const slot = (a: string) => `coalesce(sum(due) filter (where ${a}),0)`, age = 'current_date - sale_date'
      list = await rows(pool, `select client_id id, client_name, client_code, max(mobile) mobile, count(*)::int tickets, min(sale_date) oldest, ${slot(`${age} <= 7`)} d7, ${slot(`${age} between 8 and 15`)} d15, ${slot(`${age} between 16 and 30`)} d30, ${slot(`${age} between 31 and 60`)} d60, ${slot(`${age} > 60`)} d61, sum(due) due
        from ${DUE} x ${w} and x.due > 0 group by 1,2,3 order by due desc, client_name ${page(q)}`, w.args)
      return { rows: list, total: (await one(pool, `select count(distinct client_id)::int n from ${DUE} x ${w} and x.due > 0`, w.args))!.n, summary }
    }
    if (q.tab === 'staff') { list = await rows(pool, `select sales_by id, sales_by_name, string_agg(distinct branch_name, ', ') branch_name, count(distinct client_id)::int clients, ${sums} from ${DUE} x ${w} group by 1,2 order by due desc`, w.args); total = list.length }
    else if (q.tab === 'tickets') { list = await rows(pool, `select x.*, x.due_amount-x.due collected, (select max(adate) from allocations a where a.sale_id=x.id) collection_date from ${DUE} x ${w} order by x.sale_date desc, x.id desc ${page(q)}`, w.args); total = summary!.tickets }
    else if (q.tab === 'collected') {
      const cw = new Where().when(scopeBranch(user, q), 's.branch_id = ?').when(d.from, 'al.adate >= ?').when(d.to, 'al.adate <= ?').when(like(q.search), '(s.client_name ilike ? or s.ticket_no ilike ? or s.pnr ilike ? or r.receipt_no ilike ?)')
        .add(`(al.source<>'RECEIPT' or r.origin='COLLECTION') and s.category<>'REFUND'`)
      const from = `from allocations al join v_sales s on s.id=al.sale_id left join receipts r on al.source='RECEIPT' and r.id=al.source_id left join adjustments ad on al.source='ADJUSTMENT' and ad.id=al.source_id left join sales rf on al.source='REFUND' and rf.id=al.source_id left join users u on u.id=coalesce(r.created_by, ad.created_by, rf.created_by) ${cw}`
      list = await rows(pool, `select al.id, al.adate, coalesce(r.receipt_no, ad.voucher_no, rf.invoice_no) receipt_no, s.invoice_no, s.client_name, s.ticket_no, s.pnr, s.passenger_name, s.branch_name, u.name collected_by, coalesce(r.method, al.source) payment_type, al.amount, coalesce(r.note, ad.note, '') note ${from} order by al.id desc ${page(q)}`, cw.args)
      total = (await one(pool, `select count(*)::int n ${from}`, cw.args))!.n
    } else { list = await rows(pool, `select client_id id, client_name, client_code, max(mobile) mobile, string_agg(distinct sales_by_name, ', ') sales_by_name, ${sums} from ${DUE} x ${w} group by 1,2,3 order by due desc, client_name ${page(q)}`, w.args); total = (await one(pool, `select count(distinct client_id)::int n from ${DUE} x ${w}`, w.args))!.n }
    return { rows: list, total, summary }
  })
  route(app, 'POST', '/due/collect', 'due.collect', async ({ user, body }) => tx(c => createEntry(c, user, { ...(body as object), type: 'DUE_COLLECTION' })))
}
