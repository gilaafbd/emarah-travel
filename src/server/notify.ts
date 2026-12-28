// E-mail and SMS: what is sent, to whom, and the queue that sends it after the entry is saved.
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import nodemailer from 'nodemailer'
import { one, pool, rows, tx, type Db } from './db.ts'
import { bad } from './http.ts'

export const NOTIFY = {
  smtp_host: '', smtp_port: 587, smtp_user: '', smtp_from: '', sms_url: '', sms_method: 'GET' as 'GET' | 'POST', sms_body: '',
  sale_email: false, sale_sms: false, receipt_email: false, receipt_sms: false, base_url: '',
  sale_text: 'Dear {name}, your ticket {ticket} (PNR {pnr}) {route} is issued. Flight: {flight}. Invoice {invoice}, total {total} SAR, due {due} SAR. {agency}',
  receipt_text: 'Dear {name}, we received {amount} SAR. Receipt {receipt}. Your remaining due is {due} SAR. {agency}',
}
export type Notify = typeof NOTIFY
export async function notifySettings(c: Db): Promise<Notify> {
  return { ...NOTIFY, ...((await one(c, `select value from settings where key='notify'`))?.value ?? {}) }
}
const secret = async (c: Db, key: string) => ((await one(c, 'select value from secrets where key=$1', [key]))?.value as string) ?? ''
export const saveSecret = (c: Db, key: string, value: string) => c.query('insert into secrets (key, value) values ($1,$2) on conflict (key) do update set value=$2', [key, value])
export const ready = (n: Notify) => ({ email: !!(n.smtp_host && n.smtp_from), sms: !!n.sms_url })

/** A number as gateways want it: country code first. Local Saudi (05…) and Bangladeshi (01…) numbers are completed. */
export function intlMobile(m: string) {
  const d = m.replace(/\D/g, '').replace(/^00/, '')
  if (/^05\d{8}$/.test(d)) return `966${d.slice(1)}`
  if (/^5\d{8}$/.test(d)) return `966${d}`
  if (/^01\d{9}$/.test(d)) return `88${d}`
  return d.length >= 10 && !d.startsWith('0') ? d : ''
}
export const isEmail = (s: string) => /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/.test(s)

const fill = (t: string, v: Record<string, unknown>) => t.replace(/\{(\w+)\}/g, (_, k) => String(v[k] ?? '')).replace(/\(PNR \)|Flight: \. /g, '').replace(/ {2,}/g, ' ').trim()
const amt = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const nice = (d: string | null) => (d ? new Date(`${d}T00:00Z`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '')

export async function enqueue(c: Db, u: { id: number }, channel: 'EMAIL' | 'SMS', to: string, subject: string, body: string, branchId: number) {
  await c.query('insert into outbox (channel, recipient, subject, body, branch_id, created_by) values ($1,$2,$3,$4,$5,$6)', [channel, to, subject.slice(0, 200), body.slice(0, 4000), branchId, u.id])
  setTimeout(() => flush().catch(() => {}), 1500).unref()
}
const agency = async (c: Db) => ((await one(c, `select value->>'name' n from settings where key='company'`))?.n as string) ?? ''

export async function saleText(c: Db, id: number) {
  const s = await one(c, 'select * from v_sales where id=$1', [id])
  if (!s) return null
  const cl = await one(c, 'select name, email from clients where id=$1', [s.client_id])
  const group = s.group_no ? await one(c, 'select sum(sell) sell, sum(due) due, string_agg(ticket_no, \', \' order by id) ticket_no from v_sales where group_no=$1', [s.group_no]) : null
  const v = { name: s.customer_type === 'REGULAR' ? cl!.name : s.passenger_name, passenger: s.passenger_name, ticket: group?.ticket_no ?? s.ticket_no, pnr: s.pnr, route: s.route, flight: nice(s.flight_date), invoice: s.invoice_no, total: amt(group?.sell ?? s.sell), due: amt(group?.due ?? s.due), agency: await agency(c) }
  return { sale: s, email: cl!.email as string, v }
}
/** After a ticket is saved, when the agency switched it on. */
export async function saleMessage(c: Db, u: { id: number }, id: number) {
  const n = await notifySettings(c), on = ready(n)
  if (!(n.sale_email && on.email) && !(n.sale_sms && on.sms)) return
  const t = await saleText(c, id)
  if (!t || !['TICKET', 'REISSUE'].includes(t.sale.category)) return
  const body = fill(n.sale_text, t.v)
  if (n.sale_email && on.email && isEmail(t.email)) await enqueue(c, u, 'EMAIL', t.email, `Ticket ${t.v.ticket}, invoice ${t.v.invoice}`, body, t.sale.branch_id)
  if (n.sale_sms && on.sms && intlMobile(t.sale.mobile)) await enqueue(c, u, 'SMS', intlMobile(t.sale.mobile), '', body, t.sale.branch_id)
}
export async function receiptMessage(c: Db, u: { id: number }, id: number) {
  const n = await notifySettings(c), on = ready(n)
  if (!(n.receipt_email && on.email) && !(n.receipt_sms && on.sms)) return
  const r = await one(c, `select r.*, k.name, k.email, k.mobile, coalesce((select sum(debit-credit) from v_ledger l where l.entity='CLIENT' and l.entity_id=k.id),0) bal from receipts r join clients k on k.id=r.client_id where r.id=$1`, [id])
  const body = fill(n.receipt_text, { name: r.name, amount: amt(r.amount), receipt: r.receipt_no, due: amt(Math.max(0, r.bal)), agency: await agency(c) })
  if (n.receipt_email && on.email && isEmail(r.email)) await enqueue(c, u, 'EMAIL', r.email, `Payment received, ${r.receipt_no}`, body, r.branch_id)
  if (n.receipt_sms && on.sms && intlMobile(r.mobile)) await enqueue(c, u, 'SMS', intlMobile(r.mobile), '', body, r.branch_id)
}

// ---------- sending ----------
const PRIVATE = /^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./
/** The server only talks to services on the public internet, never to its own neighbours. */
export async function publicHost(host: string) {
  const list = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => { throw bad(`The address "${host}" was not found`) })
  if (!list.length || list.some(a => PRIVATE.test(`${a.address}.`) || /^(::1?$|f[cd]|fe[89ab]|::ffff:)/i.test(a.address))) throw bad('This address is not on the public internet')
}
export async function sendEmail(c: Db, to: string, subject: string, text: string) {
  const n = await notifySettings(c)
  if (!ready(n).email) throw bad('E-mail is not set up yet')
  await publicHost(n.smtp_host)
  const pass = await secret(c, 'smtp_password'), port = Number(n.smtp_port) || 587
  const t = nodemailer.createTransport({ host: n.smtp_host, port, secure: port === 465, requireTLS: port !== 465, auth: n.smtp_user ? { user: n.smtp_user, pass } : undefined, connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000 })
  await t.sendMail({ from: { name: await agency(c), address: n.smtp_from }, to, subject, text })
}
export async function sendSms(c: Db, to: string, message: string) {
  const n = await notifySettings(c)
  if (!n.sms_url) throw bad('SMS is not set up yet')
  const v: Record<string, string> = { key: await secret(c, 'sms_key'), to, message }
  const put = (t: string, enc: (s: string) => string) => t.replace(/\{(key|to|message)\}/g, (_, k) => enc(v[k]))
  const url = new URL(put(n.sms_url, encodeURIComponent)), json = n.sms_body.trim().startsWith('{')
  if (url.protocol !== 'https:') throw bad('The SMS address must start with https://')
  await publicHost(url.hostname)
  const r = await fetch(url, { method: n.sms_method, redirect: 'error', signal: AbortSignal.timeout(20000), ...(n.sms_method === 'POST' ? { headers: { 'content-type': json ? 'application/json' : 'application/x-www-form-urlencoded' }, body: put(n.sms_body, json ? s => JSON.stringify(s).slice(1, -1) : encodeURIComponent) } : {}) })
  if (!r.ok) throw new Error(`The SMS service answered ${r.status}`)
}
/** Reasons a person can act on, without addresses, keys or stack traces. */
export const why = (e: any): string => {
  const m = String(e?.message ?? '')
  if (e?.status) return m
  if (e?.code === 'EAUTH' || e?.responseCode === 535) return 'The mail server did not accept the user name or password'
  if (['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'ECONNREFUSED'].includes(e?.code) || /timeout|fetch failed/i.test(m)) return 'The server of this service could not be reached. Check the address and port.'
  if (e?.responseCode) return `The mail server refused the message (${e.responseCode})`
  return m.startsWith('The SMS service answered') ? m : 'The message could not be sent'
}
let busy = false
export async function flush(send = { EMAIL: sendEmail, SMS: (c: Db, to: string, _s: string, body: string) => sendSms(c, to, body) }) {
  if (busy) return 0
  busy = true
  let n = 0
  try {
    for (;;) {
      const more = await tx(async c => {
        const [m] = await rows(c, `select * from outbox where status='PENDING' and next_at <= now() order by id limit 1 for update skip locked`)
        if (!m) return false
        try {
          await send[m.channel as 'EMAIL' | 'SMS'](c, m.recipient, m.subject, m.body)
          await c.query(`update outbox set status='SENT', sent_at=now(), tries=tries+1, error='' where id=$1`, [m.id])
          n++
        } catch (e) {
          await c.query(`update outbox set tries=tries+1, error=$2, status=case when tries>=4 then 'FAILED' else 'PENDING' end, next_at=now() + make_interval(mins => power(3, tries)::int) where id=$1`, [m.id, why(e).slice(0, 300)])
        }
        return true
      })
      if (!more) break
    }
  } finally { busy = false }
  return n
}
export function startSender() { setInterval(() => flush().catch(e => console.error('messages', e.message)), 30000).unref() }
void pool
