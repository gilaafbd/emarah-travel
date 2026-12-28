import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { hashPassword, newPassword } from '../auth.ts'
import { one, pool, rows, tx } from '../db.ts'
import { bad, dates, f, like, notFound, page, parse, route, scopeBranch, today, Where } from '../http.ts'
import { audit, head, nextNo, post } from '../ledger.ts'
import { PERMISSIONS } from '../permissions.ts'

type Master = { table: string; label: string; schema: z.ZodObject<any>; order: string; perm: string }
const active = f.bool.default(true)
const MASTERS: Record<string, Master> = {
  airlines: { table: 'airlines', label: 'Airline', order: 'name', perm: 'masters.manage', schema: z.object({ code: f.req('Code', 4).transform(s => s.toUpperCase()), numeric_code: f.text(4), name: f.req('Name', 120), is_active: active }) },
  'client-categories': { table: 'client_categories', label: 'Client category', order: 'name', perm: 'masters.manage', schema: z.object({ name: f.req('Name', 80), is_active: active }) },
  services: { table: 'services', label: 'Service', order: 'grp, name', perm: 'masters.manage', schema: z.object({ name: f.req('Name', 80), grp: z.enum(['GENERAL', 'CARGO', 'UMRAH', 'INVESTOR', 'BUILDING', 'FOOD']), default_sell: f.money, default_cost: f.money, note: f.text(300), is_active: active }) },
  branches: { table: 'branches', label: 'Branch', order: 'id', perm: 'users.manage', schema: z.object({ name: f.req('Name', 80), code: f.req('Code', 12).transform(s => s.toUpperCase()), address: f.text(300), phone: f.text(60), email: f.text(120), is_active: active }) },
}

export default async function admin(app: FastifyInstance) {
  /** Everything the forms need for their drop-down lists, in one call. */
  route(app, 'GET', '/lookups', null, async ({ user }) => {
    const br = user.all_branches ? null : user.branch_id
    const [branches, airlines, vendors, accounts, heads, categories, services, currencies, staff] = await Promise.all([
      rows(pool, 'select id, name, code from branches where is_active and ($1::int is null or id=$1) order by id', [br]),
      rows(pool, 'select id, code, name from airlines where is_active order by name'),
      rows(pool, 'select id, name, kind from vendors where is_active order by name'),
      rows(pool, 'select id, name, kind, bank_name, branch_id from accounts where is_active and ($1::int is null or branch_id=$1) order by kind desc, name', [br]),
      rows(pool, `select id, name, kind, grp, system_key from heads where is_active and grp <> 'SYSTEM' order by sort, name`),
      rows(pool, 'select id, name from client_categories where is_active order by name'),
      rows(pool, 'select id, name, grp, default_sell, default_cost from services where is_active order by name'),
      rows(pool, `select code, name, rate from currencies where is_active order by code='SAR' desc, code`),
      rows(pool, 'select id, name, branch_id from users where is_active and ($1::int is null or branch_id=$1) order by name', [br]),
    ])
    return { branches, airlines, vendors, accounts, heads, categories, services, currencies, staff }
  })

  for (const [url, m] of Object.entries(MASTERS)) {
    const cols = Object.keys(m.schema.shape)
    route(app, 'GET', `/admin/${url}`, m.perm, async ({ q }) => {
      const w = new Where().when(like(q.search), 'name ilike ?').when(url === 'services' ? q.grp : null, 'grp = ?')
      return { rows: await rows(pool, `select * from ${m.table} ${w} order by ${m.order}`, w.args) }
    })
    route(app, 'POST', `/admin/${url}`, m.perm, async ({ user, body }) => tx(async c => {
      const b: any = parse(m.schema, body)
      const r = await one(c, `insert into ${m.table} (${cols.join(',')}) values (${cols.map((_, i) => `$${i + 1}`).join(',')}) returning id`, cols.map(k => b[k]))
      // each new branch starts with its own cash drawer
      if (url === 'branches') await c.query(`insert into accounts (name, kind, branch_id) values ($1,'CASH',$2)`, [`Cash Drawer - ${b.name}`, r!.id])
      await audit(c, user, 'CREATE', m.table, r!.id, `${m.label} "${b.name}" added`)
      return r
    }))
    route(app, 'PUT', `/admin/${url}/:id`, m.perm, async ({ user, body, id }) => tx(async c => {
      const b: any = parse(m.schema, body)
      if (url === 'branches' && !b.is_active && (await one(c, 'select 1 from users where branch_id=$1 and is_active limit 1', [id]))) throw bad('Move this branch\'s active users to another branch first')
      const r = await c.query(`update ${m.table} set ${cols.map((k, i) => `${k}=$${i + 2}`).join(',')} where id=$1`, [id, ...cols.map(k => b[k])])
      if (!r.rowCount) throw notFound(m.label)
      await audit(c, user, 'UPDATE', m.table, id, `${m.label} "${b.name}" changed`, b)
    }))
  }

  // ---------- vendors: with balance and opening balance ----------
  const vendor = z.object({ name: f.req('Name', 120), kind: z.enum(['AGENT', 'PORTAL', 'AIRLINE', 'IATA', 'SUPPLIER', 'SUB_AGENT', 'STAFF']), phone: f.text(60), email: f.text(120), note: f.text(500), is_active: active })
  route(app, 'GET', '/admin/vendors', ['masters.manage', 'reports.view'], async ({ q }) => {
    const w = new Where().when(like(q.search), 'v.name ilike ?')
    return { rows: await rows(pool, `select v.*, coalesce((select sum(debit-credit) from v_ledger l where l.entity='VENDOR' and l.entity_id=v.id),0) balance from vendors v ${w} order by v.name`, w.args) }
  })
  route(app, 'POST', '/admin/vendors', 'masters.manage', async ({ user, body }) => tx(async c => {
    const b = parse(vendor.extend({ opening: f.money, opening_type: z.enum(['PAYABLE', 'ADVANCE']).default('PAYABLE') }), body)
    const v = await one(c, 'insert into vendors (name, kind, phone, email, note, is_active) values ($1,$2,$3,$4,$5,$6) returning id', [b.name, b.kind, b.phone, b.email, b.note, b.is_active])
    if (b.opening) {
      const pay = b.opening_type === 'PAYABLE'
      await post(c, { voucher: await nextNo(c, 'OB'), date: await today(c), branchId: user.branch_id, module: 'OPENING', refTable: 'vendors', refId: v!.id, narration: `Opening balance, ${b.name}`, userId: user.id }, [
        { e: 'VENDOR', id: v!.id, dr: pay ? 0 : b.opening, cr: pay ? b.opening : 0 }, { e: 'HEAD', id: await head(c, 'OPENING'), dr: pay ? b.opening : 0, cr: pay ? 0 : b.opening }])
    }
    await audit(c, user, 'CREATE', 'vendors', v!.id, `Vendor "${b.name}" added`)
    return v
  }))
  route(app, 'PUT', '/admin/vendors/:id', 'masters.manage', async ({ user, body, id }) => tx(async c => {
    const b = parse(vendor, body)
    if (!(await c.query('update vendors set name=$2, kind=$3, phone=$4, email=$5, note=$6, is_active=$7 where id=$1', [id, b.name, b.kind, b.phone, b.email, b.note, b.is_active])).rowCount) throw notFound('Vendor')
    await audit(c, user, 'UPDATE', 'vendors', id, `Vendor "${b.name}" changed`, b)
  }))

  // ---------- cash and bank accounts ----------
  const account = z.object({ name: f.req('Name', 120), kind: z.enum(['CASH', 'BANK', 'POS']), bank_name: f.text(80), account_no: f.text(60), branch_id: f.id, is_active: active })
  route(app, 'GET', '/admin/accounts', ['masters.manage', 'transfer.view'], async ({ user, q }) => {
    const w = new Where().when(scopeBranch(user, q), 'a.branch_id = ?').when(like(q.search), 'a.name ilike ?')
    return { rows: await rows(pool, `select a.*, b.name branch_name, coalesce((select sum(debit-credit) from v_ledger l where l.entity='ACCOUNT' and l.entity_id=a.id),0) balance
      from accounts a join branches b on b.id=a.branch_id ${w} order by b.id, a.kind desc, a.name`, w.args) }
  })
  route(app, 'POST', '/admin/accounts', 'masters.manage', async ({ user, body }) => tx(async c => {
    const b = parse(account.extend({ opening: z.preprocess(v => v || 0, z.coerce.number().min(-1e11).max(1e11)) }), body)
    const a = await one(c, 'insert into accounts (name, kind, bank_name, account_no, branch_id, is_active) values ($1,$2,$3,$4,$5,$6) returning id', [b.name, b.kind, b.bank_name, b.account_no, b.branch_id, b.is_active])
    if (b.opening) await post(c, { voucher: await nextNo(c, 'OB'), date: await today(c), branchId: b.branch_id, module: 'OPENING', refTable: 'accounts', refId: a!.id, narration: `Opening balance, ${b.name}`, userId: user.id },
      [{ e: 'ACCOUNT', id: a!.id, dr: b.opening }, { e: 'HEAD', id: await head(c, 'OPENING'), cr: b.opening }])
    await audit(c, user, 'CREATE', 'accounts', a!.id, `Account "${b.name}" added`)
    return a
  }))
  route(app, 'PUT', '/admin/accounts/:id', 'masters.manage', async ({ user, body, id }) => tx(async c => {
    const b = parse(account, body)
    const old = await one(c, 'select * from accounts where id=$1', [id])
    if (!old) throw notFound('Account')
    if ((old.kind === 'CASH') !== (b.kind === 'CASH') || old.branch_id !== b.branch_id) {
      if (await one(c, `select 1 from journal_lines where entity='ACCOUNT' and entity_id=$1 limit 1`, [id])) throw bad('This account already has transactions, so its type and branch cannot change')
    }
    await c.query('update accounts set name=$2, kind=$3, bank_name=$4, account_no=$5, branch_id=$6, is_active=$7 where id=$1', [id, b.name, b.kind, b.bank_name, b.account_no, b.branch_id, b.is_active])
    await audit(c, user, 'UPDATE', 'accounts', id, `Account "${b.name}" changed`)
  }))

  // ---------- income and expense heads ----------
  const headSchema = z.object({ name: f.req('Name', 120), kind: z.enum(['INCOME', 'COST', 'EXPENSE']), grp: z.enum(['TICKET', 'GENERAL', 'CARGO', 'UMRAH', 'INVESTOR', 'BUILDING', 'FOOD', 'OPERATING']), is_active: active })
    .refine(b => (b.kind === 'EXPENSE') === (b.grp === 'OPERATING'), 'Expenses belong to the "Operating" group, income and cost to a business group')
  route(app, 'GET', '/admin/heads', 'masters.manage', async ({ q }) => {
    const w = new Where().add(`grp <> 'SYSTEM'`).when(like(q.search), 'name ilike ?')
    return { rows: await rows(pool, `select * from heads ${w} order by sort, name`, w.args) }
  })
  route(app, 'POST', '/admin/heads', 'masters.manage', async ({ user, body }) => tx(async c => {
    const b = parse(headSchema, body)
    const r = await one(c, 'insert into heads (name, kind, grp, is_active, sort) values ($1,$2,$3,$4,900) returning id', [b.name, b.kind, b.grp, b.is_active])
    await audit(c, user, 'CREATE', 'heads', r!.id, `Head "${b.name}" added`)
    return r
  }))
  route(app, 'PUT', '/admin/heads/:id', 'masters.manage', async ({ user, body, id }) => tx(async c => {
    const b = parse(headSchema, body)
    const old = await one(c, 'select * from heads where id=$1', [id])
    if (!old || old.grp === 'SYSTEM') throw notFound('Head')
    if (old.system_key && (old.kind !== b.kind || old.grp !== b.grp || !b.is_active)) throw bad('This head is used by the system. Only its name can change.')
    await c.query('update heads set name=$2, kind=$3, grp=$4, is_active=$5 where id=$1', [id, b.name, b.kind, b.grp, b.is_active])
    await audit(c, user, 'UPDATE', 'heads', id, `Head "${old.name}" changed`, b)
  }))

  // ---------- currencies ----------
  const currency = z.object({ code: f.req('Code', 3).transform(s => s.toUpperCase()), name: f.req('Name', 60), rate: z.preprocess(v => (v === '' || v == null ? null : v), z.coerce.number().positive().max(1e6).nullable()), is_active: active })
  route(app, 'GET', '/admin/currencies', 'masters.manage', async () => ({ rows: await rows(pool, 'select code id, * from currencies order by code') }))
  route(app, 'POST', '/admin/currencies', 'masters.manage', async ({ user, body }) => {
    const b = parse(currency, body)
    await pool.query('insert into currencies (code, name, rate, is_active) values ($1,$2,$3,$4) on conflict (code) do update set name=$2, rate=$3, is_active=$4', [b.code, b.name, b.code === 'SAR' ? 1 : b.rate, b.is_active])
    await audit(pool, user, 'UPDATE', 'currencies', b.code, `Currency ${b.code} set to ${b.rate ?? 'typed at entry'}`)
  })

  // ---------- users and roles ----------
  route(app, 'GET', '/admin/roles', 'users.manage', async () => ({ rows: await rows(pool, 'select r.*, (select count(*)::int from users u where u.role_id=r.id) users from roles r order by r.is_system desc, r.id'), permissions: PERMISSIONS }))
  const role = z.object({ name: f.req('Name', 60), all_branches: f.bool, permissions: z.array(z.string()).transform(a => a.filter(p => p in PERMISSIONS)) })
  route(app, 'POST', '/admin/roles', 'users.manage', async ({ user, body }) => tx(async c => {
    const b = parse(role, body)
    const r = await one(c, 'insert into roles (name, permissions, all_branches) values ($1,$2,$3) returning id', [b.name, b.permissions, b.all_branches])
    await audit(c, user, 'CREATE', 'roles', r!.id, `Role "${b.name}" added`, b)
    return r
  }))
  route(app, 'PUT', '/admin/roles/:id', 'users.manage', async ({ user, body, id }) => tx(async c => {
    const b = parse(role, body)
    const old = await one(c, 'select * from roles where id=$1', [id])
    if (!old) throw notFound('Role')
    if (old.is_system) throw bad('The Super Admin role cannot be changed')
    await c.query('update roles set name=$2, permissions=$3, all_branches=$4 where id=$1', [id, b.name, b.permissions, b.all_branches])
    await audit(c, user, 'UPDATE', 'roles', id, `Role "${b.name}" changed`, { before: old.permissions, after: b.permissions })
  }))

  const userBase = { name: f.req('Name', 120), username: f.req('User name', 60), email: f.text(120), phone: f.text(40), role_id: f.id, branch_id: f.id, is_active: active }
  // only a super admin may create or touch another super admin
  const guardRole = async (c: any, me: any, roleId: number) => {
    const r = await one(c, 'select is_system from roles where id=$1', [roleId])
    if (!r) throw bad('Choose a role')
    if (r.is_system && !me.permissions.includes('*')) throw bad('Only a Super Admin can manage Super Admin users')
  }
  route(app, 'GET', '/admin/users', 'users.manage', async ({ q }) => {
    const w = new Where().when(like(q.search), '(u.name ilike ? or u.username ilike ?)')
    return { rows: await rows(pool, `select u.id, u.name, u.username, u.email, u.phone, u.role_id, u.branch_id, u.is_active, u.last_login_at, r.name role_name, b.name branch_name
      from users u join roles r on r.id=u.role_id join branches b on b.id=u.branch_id ${w} order by u.id`, w.args) }
  })
  route(app, 'POST', '/admin/users', 'users.manage', async ({ user, body }) => {
    const b = parse(z.object({ ...userBase, password: newPassword }), body)
    const hash = await hashPassword(b.password)
    return tx(async c => {
      await guardRole(c, user, b.role_id)
      const r = await one(c, `insert into users (name, username, email, phone, role_id, branch_id, is_active, password_hash, must_change_password) values ($1,$2,$3,$4,$5,$6,$7,$8,true) returning id`,
        [b.name, b.username, b.email, b.phone, b.role_id, b.branch_id, b.is_active, hash])
      await audit(c, user, 'CREATE', 'users', r!.id, `User "${b.username}" added`)
      return r
    })
  })
  route(app, 'PUT', '/admin/users/:id', 'users.manage', async ({ user, body, id }) => {
    const b = parse(z.object({ ...userBase, password: z.union([z.literal(''), newPassword]).optional() }), body)
    const hash = b.password ? await hashPassword(b.password) : null
    await tx(async c => {
      const old = await one(c, 'select role_id from users where id=$1', [id])
      if (!old) throw notFound('User')
      await guardRole(c, user, old.role_id)
      await guardRole(c, user, b.role_id)
      if (id === user.id && (!b.is_active || b.role_id !== old.role_id)) throw bad('You cannot switch off or change the role of your own account')
      await c.query('update users set name=$2, username=$3, email=$4, phone=$5, role_id=$6, branch_id=$7, is_active=$8 where id=$1', [id, b.name, b.username, b.email, b.phone, b.role_id, b.branch_id, b.is_active])
      if (hash) await c.query('update users set password_hash=$2, must_change_password=$3 where id=$1', [id, hash, id !== user.id])
      if (hash && id !== user.id || !b.is_active) await c.query('delete from sessions where user_id=$1', [id])
      await audit(c, user, 'UPDATE', 'users', id, `User "${b.username}" changed${hash ? ' (new password)' : ''}`)
    })
  })

  // ---------- configuration ----------
  const SETTINGS: Record<string, z.ZodType> = {
    company: z.object({ name: f.req('Agency name', 120), email: f.text(120), mobile: f.text(60), address1: f.text(200), address2: f.text(200), extra: f.text(200), facebook: f.text(200), website: f.text(200), vat_no: f.text(40), currency: z.literal('SAR').default('SAR'), logo_file_id: f.idOpt }),
    invoice: z.object({
      customer_label: f.text(60), authority_label: f.text(60), signature_file_id: f.idOpt, watermark_file_id: f.idOpt, auto_signature: f.bool, due_stamp: f.bool, paid_stamp: f.bool, watermark: f.bool, footer_note: f.text(2000),
      sections: z.array(z.object({ key: z.string().max(30), on: z.boolean() })).max(20).default([]), language: z.enum(['en', 'bn']).default('en'), show_qr: f.bool, show_words: f.bool, show_tax: f.bool,
    }).partial(),
  }
  route(app, 'PUT', '/admin/settings/:key', 'config.manage', async ({ user, body, req }) => {
    const key = (req.params as any).key as string
    if (!SETTINGS[key]) throw notFound('Setting')
    const b: any = parse(SETTINGS[key], body)
    await tx(async c => {
      for (const id of [b.logo_file_id, b.signature_file_id, b.watermark_file_id]) if (id) await c.query(`update files set entity='company', entity_id=1 where id=$1 and (uploaded_by=$2 or entity='company')`, [id, user.id])
      await c.query('insert into settings (key, value) values ($1,$2) on conflict (key) do update set value=$2', [key, JSON.stringify(b)])
      await audit(c, user, 'UPDATE', 'settings', key, `Configuration "${key}" saved`)
    })
  })

  route(app, 'GET', '/admin/audit', 'audit.view', async ({ user, q }) => {
    const d = dates(q)
    const w = new Where().when(scopeBranch(user, q), 'a.branch_id = ?').when(d.from, 'a.at >= ?::date').when(d.to, 'a.at < ?::date + 1').when(q.action, 'a.action = ?').when(Number(q.staff) || null, 'a.user_id = ?').when(like(q.search), '(a.summary ilike ? or u.name ilike ?)')
    return {
      rows: await rows(pool, `select a.id, a.at, a.action, a.entity, a.entity_id, a.summary, a.detail, a.ip, u.name user_name, b.name branch_name from audit_logs a left join users u on u.id=a.user_id left join branches b on b.id=a.branch_id ${w} order by a.id desc ${page(q)}`, w.args),
      total: (await one(pool, `select count(*)::int n from audit_logs a left join users u on u.id=a.user_id ${w}`, w.args))!.n,
    }
  })
}
