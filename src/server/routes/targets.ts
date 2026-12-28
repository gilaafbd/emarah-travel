import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { one, pool, rows, tx } from '../db.ts'
import { bad, f, notFound, parse, route } from '../http.ts'
import { audit } from '../ledger.ts'

/** Sales targets: what the agency, a branch or a staff member should reach in a period, and how far they are. */
export default async function targets(app: FastifyInstance) {
  route(app, 'GET', '/targets', 'targets.view', async ({ user, q }) => ({
    rows: await rows(pool, `select t.*, b.name branch_name, u.name user_name, current_date > t.end_date ended, current_date < t.start_date not_started, greatest(t.end_date - current_date, 0) days_left,
        coalesce((select case t.metric when 'SALES' then sum(s.sell) when 'PROFIT' then sum(s.profit) else count(*) filter (where s.category in ('TICKET','REISSUE')) end
          from v_sales s where s.op_status<>'VOIDED' and s.sale_date between t.start_date and t.end_date and (t.branch_id is null or s.branch_id=t.branch_id) and (t.user_id is null or s.sales_by=t.user_id)),0) reached
      from targets t left join branches b on b.id=t.branch_id left join users u on u.id=t.user_id
      where t.deleted_at is null and ($1::int is null or t.branch_id=$1 or u.branch_id=$1) and ($2::boolean is not true or t.end_date >= current_date) order by t.end_date desc, t.id desc`, [user.all_branches ? null : user.branch_id, q.open === '1']),
  }))
  const schema = z.object({ title: f.req('Title', 120), scope: z.enum(['AGENCY', 'BRANCH', 'STAFF']), branch_id: f.idOpt, user_id: f.idOpt, metric: z.enum(['SALES', 'PROFIT', 'TICKETS']), amount: f.amount, start_date: f.date, end_date: f.date, reward: f.text(200) })
  const read = (body: unknown) => {
    const b = parse(schema, body)
    if (b.end_date < b.start_date) throw bad('The last day is before the first day')
    if (b.scope === 'BRANCH' && !b.branch_id) throw bad('Choose the branch')
    if (b.scope === 'STAFF' && !b.user_id) throw bad('Choose the staff member')
    return [b.title, b.scope, b.scope === 'BRANCH' ? b.branch_id : null, b.scope === 'STAFF' ? b.user_id : null, b.metric, b.amount, b.start_date, b.end_date, b.reward]
  }
  route(app, 'POST', '/targets', 'targets.manage', async ({ user, body }) => tx(async c => {
    const v = read(body)
    const r = await one(c, 'insert into targets (title, scope, branch_id, user_id, metric, amount, start_date, end_date, reward, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id', [...v, user.id])
    await audit(c, user, 'CREATE', 'targets', r!.id, `Target "${v[0]}" added`)
    return r
  }))
  route(app, 'PUT', '/targets/:id', 'targets.manage', async ({ user, id, body }) => tx(async c => {
    const v = read(body)
    if (!(await c.query('update targets set title=$2, scope=$3, branch_id=$4, user_id=$5, metric=$6, amount=$7, start_date=$8, end_date=$9, reward=$10 where id=$1 and deleted_at is null', [id, ...v])).rowCount) throw notFound('Target')
    await audit(c, user, 'UPDATE', 'targets', id, `Target "${v[0]}" changed`)
  }))
  route(app, 'DELETE', '/targets/:id', 'targets.manage', async ({ user, id }) => tx(async c => {
    const r = await one(c, 'update targets set deleted_at=now() where id=$1 and deleted_at is null returning title', [id])
    if (!r) throw notFound('Target')
    await audit(c, user, 'DELETE', 'targets', id, `Target "${r.title}" deleted`)
  }))
}
