import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { one, pool, rows, tx } from '../db.ts'
import { AppError, assertBranch, bad, dates, f, like, notFound, page, parse, route, scopeBranch, Where, type User } from '../http.ts'
import { audit } from '../ledger.ts'
import { enqueue, flush, isEmail, notifySettings, ready, saleText, saveSecret, sendEmail, sendSms, why } from '../notify.ts'

export default async function messages(app: FastifyInstance) {
  // whoever controls the mail server could read password-reset links, so only a Super Admin may change it
  const top = (u: User) => { if (!u.permissions.includes('*')) throw new AppError(403, 'Only a Super Admin can change this') }
  route(app, 'GET', '/admin/notify', 'config.manage', async ({ user }) => {
    top(user)
    const has = new Set((await rows(pool, 'select key from secrets')).map(r => r.key))
    return { ...(await notifySettings(pool)), has_smtp_password: has.has('smtp_password'), has_sms_key: has.has('sms_key') }
  })
  route(app, 'PUT', '/admin/notify', 'config.manage', async ({ user, body, req }) => {
    top(user)
    const b = parse(z.object({
      smtp_host: f.text(120), smtp_port: z.coerce.number().int().min(1).max(65535).default(587), smtp_user: f.text(160), smtp_from: f.text(160), smtp_password: f.text(300),
      sms_url: f.text(600), sms_method: z.enum(['GET', 'POST']).default('GET'), sms_body: f.text(1000), sms_key: f.text(500),
      sale_email: f.bool, sale_sms: f.bool, receipt_email: f.bool, receipt_sms: f.bool, sale_text: f.req('Ticket message', 600), receipt_text: f.req('Payment message', 600),
    }), body)
    if (b.smtp_from && !isEmail(b.smtp_from)) throw bad('Enter a valid sender e-mail address')
    if (b.sms_url && !/^https:\/\//i.test(b.sms_url)) throw bad('The SMS address must start with https://')
    if (b.sms_url && !/\{to\}/.test(b.sms_url + b.sms_body)) throw bad('Write {to} where the mobile number belongs')
    const { smtp_password, sms_key, ...rest } = b
    await tx(async c => {
      if (smtp_password) await saveSecret(c, 'smtp_password', smtp_password)
      if (sms_key) await saveSecret(c, 'sms_key', sms_key)
      await c.query(`insert into settings (key, value) values ('notify',$1) on conflict (key) do update set value=$1`, [JSON.stringify({ ...rest, base_url: req.headers.origin ?? (await notifySettings(c)).base_url })])
      await audit(c, user, 'UPDATE', 'settings', 'notify', 'Message settings saved')
    })
  })
  route(app, 'POST', '/admin/notify/test', 'config.manage', async ({ user, body }) => {
    top(user)
    const b = parse(z.object({ channel: z.enum(['EMAIL', 'SMS']), to: f.req('Receiver', 160) }), body)
    if (b.channel === 'EMAIL' && !isEmail(b.to)) throw bad('Enter a valid e-mail address')
    try {
      if (b.channel === 'EMAIL') await sendEmail(pool, b.to, 'Test message', 'This is a test. Your e-mail settings work.')
      else await sendSms(pool, b.to.replace(/\D/g, ''), 'This is a test. Your SMS settings work.')
    } catch (e) { throw bad(why(e)) }
  })

  route(app, 'GET', '/admin/messages', 'config.manage', async ({ user, q }) => {
    const d = dates(q)
    const w = new Where().when(scopeBranch(user, q), 'm.branch_id = ?').when(q.status, 'm.status = ?').when(q.channel, 'm.channel = ?').when(d.from, 'm.created_at >= ?::date').when(d.to, 'm.created_at < ?::date + 1').when(like(q.search), '(m.recipient ilike ? or m.body ilike ?)')
    return { rows: await rows(pool, `select m.id, m.channel, m.recipient, m.subject, m.body, m.status, m.tries, m.error, m.created_at, m.sent_at, u.name created_by_name from outbox m left join users u on u.id=m.created_by ${w} order by m.id desc ${page(q)}`, w.args),
      total: (await one(pool, `select count(*)::int n from outbox m ${w}`, w.args))!.n }
  })
  route(app, 'POST', '/admin/messages/:id/retry', 'config.manage', async ({ user, id }) => {
    const m = await one(pool, 'select branch_id from outbox where id=$1', [id])
    if (!m) throw notFound('Message')
    assertBranch(user, m.branch_id)
    await pool.query(`update outbox set status='PENDING', tries=0, next_at=now() where id=$1 and status<>'SENT'`, [id])
    setTimeout(() => flush().catch(() => {}), 100).unref()
  })

  /** Send one invoice's details to an address the staff member typed. */
  route(app, 'POST', '/sales/:id/send', 'sales.view', async ({ user, id, body }) => tx(async c => {
    const b = parse(z.object({ to: f.req('E-mail', 160) }), body)
    if (!isEmail(b.to)) throw bad('Enter a valid e-mail address')
    if (!ready(await notifySettings(c)).email) throw bad('E-mail is not set up yet. A Super Admin can do it under Configuration, Messages.')
    const t = await saleText(c, id)
    if (!t) throw notFound('Sale')
    assertBranch(user, t.sale.branch_id)
    const v = t.v, refund = t.sale.category === 'REFUND'
    const text = [`Dear ${v.name},`, '', `${refund ? 'Refund' : 'Invoice'} ${v.invoice}`, v.ticket && `Ticket: ${v.ticket}`, v.pnr && `PNR: ${v.pnr}`, `Passenger: ${v.passenger}`, v.route && `Route: ${v.route}`, v.flight && `Flight date: ${v.flight}`, '',
      refund ? `Refund: ${t.sale.client_refund.toFixed(2)} SAR` : `Total: ${v.total} SAR`, !refund && `Balance due: ${v.due} SAR`, '', v.agency].filter(x => x !== false && x !== undefined && (x !== null)).filter((x, i, l) => x !== '' || l[i - 1] !== '').join('\n')
    await enqueue(c, user, 'EMAIL', b.to, `${refund ? 'Refund' : 'Invoice'} ${v.invoice} from ${v.agency}`, text, t.sale.branch_id)
    await audit(c, user, 'SEND', 'sale', id, `${v.invoice} e-mailed to ${b.to}`)
  }))
}
