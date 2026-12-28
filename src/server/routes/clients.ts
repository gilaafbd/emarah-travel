import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { one, pool, rows, tx, type Db } from '../db.ts'
import { applyCredits } from '../engine.ts'
import { assertBranch, bad, f, like, notFound, page, parse, r2, route, scopeBranch, targetBranch, today, Where, type User } from '../http.ts'
import { audit, balance, head, linkFiles, nextNo, post } from '../ledger.ts'

const schema = z.object({
  code: f.text(20), name: f.req('Name', 160), category_id: f.idOpt, client_type: z.enum(['Individual', 'B2B', 'B2C', 'Corporate', 'Sub-Agent']).default('Individual'),
  cr_name: f.text(160), cr_no: f.text(60), vat_no: f.text(60), email: f.text(120), mobile: f.req('Mobile number', 40), mobile2: f.text(40), address: f.text(300),
  contact_person: f.text(120), source: f.text(80), commission_pct: z.preprocess(v => v || 0, z.coerce.number().min(0).max(100)), credit_limit: f.money,
  branch_id: f.idOpt, relation_user_id: f.idOpt, is_active: f.bool.default(true), is_walkin: f.bool.default(false),
})
const BAL = `coalesce((select sum(debit-credit) from v_ledger l where l.entity='CLIENT' and l.entity_id=c.id),0)`

export async function getClient(db: Db, u: User, id: number) {
  const c = await one(db, `select c.*, k.name category_name, b.name branch_name, r.name relation_name, cu.name created_by_name, ${BAL} balance
    from clients c join branches b on b.id=c.branch_id left join client_categories k on k.id=c.category_id left join users r on r.id=c.relation_user_id left join users cu on cu.id=c.created_by
    where c.id=$1 and c.deleted_at is null`, [id])
  if (!c) throw notFound('Client')
  assertBranch(u, c.branch_id)
  return c
}

export default async function clients(app: FastifyInstance) {
  route(app, 'GET', '/clients', 'clients.view', async ({ user, q }) => {
    const w = new Where().add('c.deleted_at is null').when(scopeBranch(user, q), 'c.branch_id = ?').when(Number(q.category) || null, 'c.category_id = ?')
      .when(Number(q.staff) || null, 'c.relation_user_id = ?').when(q.kind === 'walkin' ? true : q.kind === 'regular' ? false : null, 'c.is_walkin = ?')
      .when(like(q.search), '(c.name ilike ? or c.code ilike ? or c.mobile ilike ? or c.email ilike ? or c.cr_no ilike ?)')
    return {
      rows: await rows(pool, `select c.*, k.name category_name, b.name branch_name, r.name relation_name, cu.name created_by_name, ${BAL} balance
        from clients c join branches b on b.id=c.branch_id left join client_categories k on k.id=c.category_id left join users r on r.id=c.relation_user_id left join users cu on cu.id=c.created_by
        ${w} order by c.id desc ${page(q)}`, w.args),
      total: (await one(pool, `select count(*)::int n from clients c ${w}`, w.args))!.n,
    }
  })
  /** Quick search for the client picker. */
  route(app, 'GET', '/clients-search', null, async ({ user, q }) => {
    const w = new Where().add('c.deleted_at is null and c.is_active').when(scopeBranch(user, q), 'c.branch_id = ?').when(q.regular === '1' ? false : null, 'c.is_walkin = ?')
      .when(Number(q.id) || null, 'c.id = ?').when(like(q.search), '(c.name ilike ? or c.code ilike ? or c.mobile ilike ?)')
    return { rows: await rows(pool, `select c.id, c.name, c.code, c.mobile, ${BAL} balance from clients c ${w} order by c.name limit 30`, w.args) }
  })

  route(app, 'POST', '/clients', 'clients.manage', async ({ user, body }) => tx(async c => {
    const b = parse(schema.extend({ opening: f.money, opening_type: z.enum(['DUE', 'ADVANCE']).default('DUE') }), body)
    const br = await targetBranch(c, user, b.branch_id)
    const r = await one(c, `insert into clients (code, name, category_id, client_type, cr_name, cr_no, vat_no, email, mobile, mobile2, address, contact_person, source, commission_pct, credit_limit, branch_id, relation_user_id, is_active, is_walkin, created_by)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) returning id, code`,
      [b.code || await nextNo(c, 'CL'), b.name, b.category_id, b.client_type, b.cr_name, b.cr_no, b.vat_no, b.email, b.mobile, b.mobile2, b.address, b.contact_person, b.source, b.commission_pct, b.credit_limit, br, b.relation_user_id, b.is_active, b.is_walkin, user.id])
    if (b.opening) {
      const due = b.opening_type === 'DUE'
      await post(c, { voucher: await nextNo(c, 'OB'), date: await today(c), branchId: br, module: 'OPENING', refTable: 'clients', refId: r!.id, narration: `Opening balance, ${b.name}`, userId: user.id }, [
        { e: 'CLIENT', id: r!.id, dr: due ? b.opening : 0, cr: due ? 0 : b.opening }, { e: 'HEAD', id: await head(c, 'OPENING'), dr: due ? 0 : b.opening, cr: due ? b.opening : 0 }])
    }
    await audit(c, user, 'CREATE', 'client', r!.id, `Client ${r!.code} "${b.name}" added`)
    return r
  }))
  route(app, 'PUT', '/clients/:id', 'clients.manage', async ({ user, body, id }) => tx(async c => {
    const old = await getClient(c, user, id)
    const b = parse(schema, body)
    const br = await targetBranch(c, user, b.branch_id ?? old.branch_id)
    if (br !== old.branch_id && (await one(c, `select 1 from journal_lines where entity='CLIENT' and entity_id=$1 limit 1`, [id]))) throw bad('This client already has transactions, so the branch cannot change')
    await c.query(`update clients set code=$2, name=$3, category_id=$4, client_type=$5, cr_name=$6, cr_no=$7, vat_no=$8, email=$9, mobile=$10, mobile2=$11, address=$12, contact_person=$13, source=$14, commission_pct=$15, credit_limit=$16, branch_id=$17, relation_user_id=$18, is_active=$19, is_walkin=$20 where id=$1`,
      [id, b.code || old.code, b.name, b.category_id, b.client_type, b.cr_name, b.cr_no, b.vat_no, b.email, b.mobile, b.mobile2, b.address, b.contact_person, b.source, b.commission_pct, b.credit_limit, br, b.relation_user_id, b.is_active, b.is_walkin])
    await audit(c, user, 'UPDATE', 'client', id, `Client ${old.code} "${b.name}" changed`)
  }))
  route(app, 'DELETE', '/clients/:id', 'clients.delete', async ({ user, id }) => tx(async c => {
    const cl = await getClient(c, user, id)
    if (await one(c, `select 1 from v_ledger where entity='CLIENT' and entity_id=$1 limit 1`, [id])) throw bad('This client has transactions and cannot be deleted. Switch the client off instead.')
    await c.query('update clients set deleted_at=now(), code=code || \'#\' || id where id=$1', [id])
    await audit(c, user, 'DELETE', 'client', id, `Client ${cl.code} "${cl.name}" deleted`)
  }))

  route(app, 'GET', '/clients/:id', 'clients.view', async ({ user, id }) => {
    const c = await getClient(pool, user, id)
    const t = await one(pool, `select count(*) filter (where category<>'REFUND')::int invoices, coalesce(sum(sell),0) sales, coalesce(sum(profit),0) profit, coalesce(sum(due),0) due from v_sales where client_id=$1 and op_status<>'VOIDED'`, [id])
    const credit = await one(pool, `select coalesce(sum(r.amount - coalesce((select sum(amount) from allocations a where a.source='RECEIPT' and a.source_id=r.id),0)),0)
      + coalesce((select sum(refund_unpaid) from v_sales where client_id=$1 and category='REFUND'),0) free from receipts r where r.client_id=$1 and r.direction='IN' and r.deleted_at is null`, [id])
    return { client: c, totals: { ...t, credit: r2(credit!.free) } }
  })
  route(app, 'GET', '/clients/:id/sales', 'clients.view', async ({ user, id, q }) => {
    await getClient(pool, user, id)
    const w = new Where().add('client_id = ?', id).when(q.category, 'category = ?').when(q.voided === '1' ? 1 : null, `(op_status='VOIDED' or category='VOID') and ?::int=1`)
    return { rows: await rows(pool, `select * from v_sales ${w} order by sale_date desc, id desc ${page(q)}`, w.args), total: (await one(pool, `select count(*)::int n from v_sales ${w}`, w.args))!.n }
  })
  route(app, 'GET', '/clients/:id/receipts', 'clients.view', async ({ user, id }) => {
    await getClient(pool, user, id)
    return { rows: await rows(pool, `select r.*, a.name account_name, u.name created_by_name, r.amount - coalesce((select sum(amount) from allocations x where x.source='RECEIPT' and x.source_id=r.id),0) unused
      from receipts r join accounts a on a.id=r.account_id left join users u on u.id=r.created_by where r.client_id=$1 and r.deleted_at is null order by r.id desc limit 2000`, [id]) }
  })
  route(app, 'POST', '/clients/:id/apply-credit', 'due.collect', async ({ user, id }) => tx(async c => {
    const cl = await getClient(c, user, id)
    const used = await applyCredits(c, id, await today(c))
    if (!used) throw bad('There is no credit or no unpaid invoice to use it on')
    await audit(c, user, 'UPDATE', 'client', id, `Credit ${used.toFixed(2)} of ${cl.name} used on unpaid invoices`)
    return { used }
  }))

  // ---------- passports, follow-ups, quotations ----------
  type Sub = { url: string; table: string; label: string; schema: z.ZodObject<any>; order: string; json?: string[] }
  const SUBS: Sub[] = [
    { url: 'passports', table: 'client_passports', label: 'Passport', order: 'id desc', schema: z.object({ holder_name: f.req('Name', 160), passport_no: f.req('Passport number', 30), person_type: z.enum(['Adult', 'Child', 'Infant']).default('Adult'), nid_no: f.text(40), mobile: f.text(40), email: f.text(120), dob: f.dateOpt, issue_date: f.dateOpt, expiry_date: f.dateOpt, note: f.text(300) }) },
    { url: 'followups', table: 'client_followups', label: 'Follow-up', order: 'follow_date desc, id desc', schema: z.object({ follow_date: f.date, purpose: f.req('Purpose', 200), kind: z.enum(['Call', 'WhatsApp', 'Visit', 'Email', 'Other']).default('Call'), status: z.enum(['Open', 'Done', 'Not interested']).default('Open'), feedback: f.text(1000), next_date: f.dateOpt }) },
  ]
  for (const s of SUBS) {
    const cols = Object.keys(s.schema.shape)
    route(app, 'GET', `/clients/:id/${s.url}`, 'clients.view', async ({ user, id }) => {
      await getClient(pool, user, id)
      return { rows: await rows(pool, `select t.*, u.name created_by_name${s.url === 'passports' ? `, (select count(*)::int from files x where x.entity='passport' and x.entity_id=t.id) attachments` : ''} from ${s.table} t left join users u on u.id=t.created_by where t.client_id=$1 and t.deleted_at is null order by ${s.order.split(', ').map(o => `t.${o}`).join(', ')}`, [id]) }
    })
    route(app, 'POST', `/clients/:id/${s.url}`, 'clients.manage', async ({ user, id, body }) => tx(async c => {
      await getClient(c, user, id)
      const b: any = parse(s.schema, body)
      const r = await one(c, `insert into ${s.table} (client_id, created_by, ${cols.join(',')}) values ($1,$2,${cols.map((_, i) => `$${i + 3}`).join(',')}) returning id`, [id, user.id, ...cols.map(k => b[k])])
      if (s.url === 'passports') await linkFiles(c, user, parse(z.object({ files: f.ids }), body).files, 'passport', r!.id)
      await audit(c, user, 'CREATE', s.table, r!.id, `${s.label} added for client #${id}`)
      return r
    }))
    route(app, 'PUT', `/client-${s.url}/:id`, 'clients.manage', async ({ user, id, body }) => tx(async c => {
      const r = await one(c, `select client_id from ${s.table} where id=$1 and deleted_at is null`, [id])
      if (!r) throw notFound(s.label)
      await getClient(c, user, r.client_id)
      const b: any = parse(s.schema, body)
      await c.query(`update ${s.table} set ${cols.map((k, i) => `${k}=$${i + 2}`).join(',')} where id=$1`, [id, ...cols.map(k => b[k])])
      if (s.url === 'passports') await linkFiles(c, user, parse(z.object({ files: f.ids }), body).files, 'passport', id)
      await audit(c, user, 'UPDATE', s.table, id, `${s.label} of client #${r.client_id} changed`)
    }))
    route(app, 'DELETE', `/client-${s.url}/:id`, 'clients.manage', async ({ user, id }) => tx(async c => {
      const r = await one(c, `select client_id from ${s.table} where id=$1 and deleted_at is null`, [id])
      if (!r) throw notFound(s.label)
      await getClient(c, user, r.client_id)
      await c.query(`update ${s.table} set deleted_at=now() where id=$1`, [id])
      await audit(c, user, 'DELETE', s.table, id, `${s.label} removed from client #${r.client_id}`)
    }))
  }
  route(app, 'GET', '/clients/:id/quotations', 'clients.view', async ({ user, id }) => {
    await getClient(pool, user, id)
    return { rows: await rows(pool, 'select t.*, u.name created_by_name, s.invoice_no from quotations t left join users u on u.id=t.created_by left join sales s on s.id=t.sale_id and s.deleted_at is null where t.client_id=$1 and t.deleted_at is null order by t.id desc', [id]) }
  })
  const quote = z.object({ quote_date: f.date, valid_until: f.dateOpt, title: f.req('Title', 200), note: f.text(1000), items: z.array(z.object({ name: f.req('Item', 200), qty: z.coerce.number().positive().max(1e5), price: f.money })).min(1, 'Add at least one item').max(50) })
  const sum = (items: { qty: number; price: number }[]) => r2(items.reduce((s, i) => s + i.qty * i.price, 0))
  route(app, 'POST', '/clients/:id/quotations', 'clients.manage', async ({ user, id, body }) => tx(async c => {
    const cl = await getClient(c, user, id)
    const b = parse(quote, body)
    const r = await one(c, 'insert into quotations (quote_no, client_id, branch_id, quote_date, valid_until, title, items, total, note, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id, quote_no',
      [await nextNo(c, 'QT'), id, cl.branch_id, b.quote_date, b.valid_until, b.title, JSON.stringify(b.items), sum(b.items), b.note, user.id])
    await audit(c, user, 'CREATE', 'quotation', r!.id, `Quotation ${r!.quote_no} for ${cl.name}`)
    return r
  }))
  const getQuote = async (db: Db, u: User, id: number) => {
    const r = await one(db, 'select t.*, u.name created_by_name, s.invoice_no from quotations t left join users u on u.id=t.created_by left join sales s on s.id=t.sale_id and s.deleted_at is null where t.id=$1 and t.deleted_at is null', [id])
    if (!r) throw notFound('Quotation')
    assertBranch(u, r.branch_id)
    return r
  }
  route(app, 'GET', '/quotations/:id', 'clients.view', async ({ user, id }) => {
    const r = await getQuote(pool, user, id)
    return { quote: r, client: await getClient(pool, user, r.client_id), branch: await one(pool, 'select name, address, phone, email from branches where id=$1', [r.branch_id]) }
  })
  route(app, 'PUT', '/quotations/:id', 'clients.manage', async ({ user, id, body }) => tx(async c => {
    const old = await getQuote(c, user, id)
    if (old.invoice_no) throw bad(`This quotation is already sold as ${old.invoice_no}`)
    const b = parse(quote, body)
    await c.query('update quotations set quote_date=$2, valid_until=$3, title=$4, items=$5, total=$6, note=$7, updated_at=now() where id=$1', [id, b.quote_date, b.valid_until, b.title, JSON.stringify(b.items), sum(b.items), b.note])
    await audit(c, user, 'UPDATE', 'quotation', id, `Quotation ${old.quote_no} changed`)
  }))
  route(app, 'POST', '/quotations/:id/status', 'clients.manage', async ({ user, id, body }) => tx(async c => {
    const old = await getQuote(c, user, id)
    const b = parse(z.object({ status: z.enum(['Open', 'Accepted', 'Declined']), sale_id: f.idOpt }), body)
    if (b.sale_id && !(await one(c, 'select 1 from sales where id=$1 and client_id=$2 and deleted_at is null', [b.sale_id, old.client_id]))) throw notFound('Sale')
    await c.query('update quotations set status=$2, sale_id=coalesce($3, sale_id), updated_at=now() where id=$1', [id, b.status, b.sale_id])
    await audit(c, user, 'UPDATE', 'quotation', id, `Quotation ${old.quote_no}: ${b.status.toLowerCase()}`)
  }))
  route(app, 'DELETE', '/quotations/:id', 'clients.manage', async ({ user, id }) => tx(async c => {
    const old = await getQuote(c, user, id)
    await c.query('update quotations set deleted_at=now() where id=$1', [id])
    await audit(c, user, 'DELETE', 'quotation', id, `Quotation ${old.quote_no} deleted`)
  }))
  void balance
}
