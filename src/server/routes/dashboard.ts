import type { FastifyInstance } from 'fastify'
import { one, pool, rows } from '../db.ts'
import { can, dates, like, r2, route, scopeBranch, Where } from '../http.ts'
import { salesWhere } from './sales.ts'

export default async function dashboard(app: FastifyInstance) {
  route(app, 'GET', '/dashboard', 'dashboard.view', async c => {
    const { user, q } = c
    const br = scopeBranch(user, q), d = dates(q)
    const w = salesWhere({ user, q: { ...q, search: '', category: '', status: '' } }).add(`s.op_status<>'VOIDED'`)
    const W = `from v_sales s ${w}`, a = w.args
    const cash = [d.from ?? '1900-01-01', d.to ?? '2999-12-31', br]
    const [sales, byBranch, byVendor, byAirline, byRoute, byStaff, daily, accounts, flow, verify, dues, topDue, voided, windowN, waiting, unmatched] = await Promise.all([
      one(pool, `select count(*) filter (where category in ('TICKET','REISSUE'))::int tickets, count(*)::int entries, coalesce(sum(sell),0) sales, coalesce(sum(cost),0) cost, coalesce(sum(profit),0) profit, coalesce(sum(profit) filter (where category='VOID'),0) void_profit,
        coalesce(sum(client_refund),0) refund_paid, count(*) filter (where category='TICKET')::int issued, count(*) filter (where category='REISSUE')::int reissued, count(*) filter (where category='REFUND')::int refunded, count(*) filter (where category='BAGGAGE' and baggage_status='IN_PROCESS')::int baggage_pending ${W}`, a),
      rows(pool, `select s.branch_id id, s.branch_name name, count(*) filter (where category in ('TICKET','REISSUE'))::int tickets, sum(sell) sales, sum(profit) profit ${W} group by 1,2 order by sales desc`, a),
      rows(pool, `select coalesce(s.vendor_name,'No vendor') name, count(*) filter (where category in ('TICKET','REISSUE'))::int tickets, sum(sell) sales ${W} group by 1 having sum(sell)>0 order by sales desc`, a),
      rows(pool, `select s.airline_code code, s.airline_name name, count(*) filter (where category in ('TICKET','REISSUE'))::int tickets, sum(sell) sales, sum(profit) profit ${W} and s.airline_id is not null group by 1,2 having sum(sell)>0 order by sales desc`, a),
      rows(pool, `select s.route name, count(*)::int tickets ${W} and s.route<>'' and category in ('TICKET','REISSUE') group by 1 order by tickets desc limit 5`, a),
      rows(pool, `select s.sales_by_name name, count(*) filter (where category in ('TICKET','REISSUE'))::int tickets, sum(sell) sales, sum(profit) profit ${W} group by 1 order by sales desc limit 10`, a),
      rows(pool, `select s.sale_date date, sum(sell) sales, sum(profit) profit ${W} group by 1 order by 1 desc limit 60`, a),
      rows(pool, `select ac.id, ac.name, ac.kind, ac.bank_name, b.name branch_name, coalesce((select sum(debit-credit) from v_ledger l where l.entity='ACCOUNT' and l.entity_id=ac.id),0) balance from accounts ac join branches b on b.id=ac.branch_id where ac.is_active and ($1::int is null or ac.branch_id=$1) order by balance desc`, [br]),
      one(pool, `select coalesce(sum(debit) filter (where module not in ('TRANSFER','OPENING')),0) inflow, coalesce(sum(credit) filter (where module not in ('TRANSFER','OPENING')),0) outflow, coalesce(sum(credit) filter (where txn_type='EXPENSE'),0) expenses from v_ledger l join accounts a on a.id=l.entity_id where l.entity='ACCOUNT' and l.jdate between $1 and $2 and ($3::int is null or a.branch_id=$3)`, cash),
      one(pool, `select count(*)::int n, coalesce(sum(amount),0) amount from receipts where deleted_at is null and verify_status='PENDING' and ($1::int is null or branch_id=$1)`, [br]),
      one(pool, `select count(distinct client_id)::int clients, coalesce(sum(due),0) due from v_sales where due>0 and ($1::int is null or branch_id=$1)`, [br]),
      rows(pool, `select client_id id, client_name name, sum(due) due from v_sales where due>0 and ($1::int is null or branch_id=$1) group by 1,2 order by due desc limit 5`, [br]),
      one(pool, `select count(*)::int n from sales where deleted_at is null and op_status='VOIDED' and sale_date between $1 and $2 and ($3::int is null or branch_id=$3)`, cash),
      // really the last 24 hours, whatever period is on screen
      one(pool, `select count(*)::int n from sales where deleted_at is null and category='TICKET' and op_status='ISSUED' and created_at > now() - interval '24 hours' and sale_date >= current_date - 1 and ($1::int is null or branch_id=$1)`, [br]),
      can(user, 'verify.view') ? rows(pool, `select r.id, r.receipt_no, r.rdate, k.name client_name, a.name account_name, r.amount, r.direction from receipts r join clients k on k.id=r.client_id join accounts a on a.id=r.account_id where r.deleted_at is null and r.verify_status='PENDING' and ($1::int is null or r.branch_id=$1) order by r.id desc limit 6`, [br]) : [],
      // what the newest statement of each bank account left open
      can(user, 'recon.view') ? rows(pool, `select i.id, i.idate, i.reference, i.description, coalesce(i.file_amount, i.soft_amount) amount, i.status, a.name account_name, b.id batch_id, count(*) over ()::int total
        from recon_items i join (select distinct on (account_id) id, account_id from recon_batches where kind='BANK' and deleted_at is null and ($1::int is null or branch_id=$1) order by account_id, id desc) b on b.id=i.batch_id join accounts a on a.id=b.account_id
        where i.status in ('ONLY_IN_FILE','ONLY_IN_SOFTWARE') order by i.idate desc nulls last, i.id limit 6`, [br]) : [],
    ])
    return { sales, byBranch, byVendor, byAirline, byRoute, byStaff, daily: daily.reverse(), accounts, flow: { ...flow, net: r2(flow!.inflow - flow!.outflow) }, verify, dues, topDue, waiting, unmatched, voided: voided!.n, void_window: windowN!.n,
      cash: r2(accounts.filter(x => x.kind === 'CASH').reduce((s, x) => s + x.balance, 0)), bank: r2(accounts.filter(x => x.kind !== 'CASH').reduce((s, x) => s + x.balance, 0)) }
  })

  route(app, 'GET', '/search', null, async ({ user, q }) => {
    const s = like(q.q)
    if (!s || q.q.trim().length < 3) return { sales: [], clients: [] }
    const br = scopeBranch(user, {})
    const sales = can(user, 'sales.view') ? await rows(pool, `select id, invoice_no, category, passenger_name, ticket_no, pnr, sale_date, sell, pay_status from v_sales where (ticket_no ilike $1 or pnr ilike $1 or gds_pnr ilike $1 or invoice_no ilike $1 or passenger_name ilike $1) and ($2::int is null or branch_id=$2) order by id desc limit 12`, [s, br]) : []
    const clients = can(user, 'clients.view') ? await rows(pool, `select id, code, name, mobile from clients where deleted_at is null and (name ilike $1 or mobile ilike $1 or code ilike $1) and ($2::int is null or branch_id=$2) order by name limit 8`, [s, br]) : []
    return { sales, clients }
  })

  route(app, 'GET', '/notifications', null, async ({ user }) => {
    const br = scopeBranch(user, {}), out: { text: string; to: string; n: number }[] = []
    const add = async (p: string, sql: string, text: (n: number) => string, to: string) => {
      if (!can(user, p)) return
      const n = (await one(pool, sql, [br]))!.n
      if (n) out.push({ n, text: text(n), to })
    }
    await add('verify.view', `select count(*)::int n from receipts where deleted_at is null and verify_status='PENDING' and ($1::int is null or branch_id=$1)`, n => `${n} receipt${n > 1 ? 's' : ''} waiting for verification`, '/accounts/verification')
    await add('gds.view', `select count(*)::int n from gds_items where status='PENDING' and ($1::int is null or branch_id=$1)`, n => `${n} GDS ticket${n > 1 ? 's' : ''} waiting in the queue`, '/gds')
    await add('due.view', `select count(*)::int n from v_sales where due>0 and sale_date < current_date - 30 and ($1::int is null or branch_id=$1)`, n => `${n} invoice${n > 1 ? 's' : ''} unpaid for more than 30 days`, '/reports/due')
    await add('sales.view', `select count(*)::int n from sales where deleted_at is null and category='BAGGAGE' and baggage_status='IN_PROCESS' and ($1::int is null or branch_id=$1)`, n => `${n} baggage request${n > 1 ? 's' : ''} in process`, '/sales?category=BAGGAGE')
    await add('clients.view', `select count(*)::int n from client_followups t join clients c on c.id=t.client_id where t.deleted_at is null and t.status='Open' and t.next_date <= current_date and ($1::int is null or c.branch_id=$1)`, n => `${n} client follow-up${n > 1 ? 's' : ''} due today`, '/clients')
    await add('clients.view', `select count(*)::int n from client_passports p join clients c on c.id=p.client_id where p.deleted_at is null and c.deleted_at is null and p.expiry_date between current_date and current_date + 180 and ($1::int is null or c.branch_id=$1)`, n => `${n} client passport${n > 1 ? 's' : ''} expiring within 6 months`, '/clients')
    if (can(user, 'config.manage')) await add('config.manage', `select count(*)::int n from outbox where status='FAILED' and created_at > now() - interval '7 days' and ($1::int is null or branch_id=$1)`, n => `${n} message${n > 1 ? 's' : ''} could not be sent`, '/admin/messages')
    return { rows: out }
  })
  void Where
}
