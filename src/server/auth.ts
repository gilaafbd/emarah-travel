import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { config } from './config.ts'
import { one, pool, rows, tx } from './db.ts'
import { AppError, bad, f, parse, route, type User } from './http.ts'
import { audit } from './ledger.ts'
import { isEmail, notifySettings, ready, sendEmail } from './notify.ts'

const kdf = promisify(scrypt) as (p: string, s: Buffer, n: number, o: object) => Promise<Buffer>
const COST = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
const COOKIE = 'et_session'
const DAYS = 14

export async function hashPassword(p: string) {
  const salt = randomBytes(16)
  return `scrypt$${salt.toString('base64')}$${(await kdf(p, salt, 32, COST)).toString('base64')}`
}
export async function checkPassword(p: string, stored: string) {
  const [, salt, hash] = stored.split('$')
  const want = Buffer.from(hash, 'base64')
  return timingSafeEqual(await kdf(p, Buffer.from(salt, 'base64'), 32, COST), want)
}
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
export const newPassword = z.string().min(10, 'Use at least 10 characters for the password').max(200)

async function startSession(reply: FastifyReply, userId: number, ip: string, ua: string, remember: boolean) {
  const token = randomBytes(32).toString('base64url')
  await pool.query(`insert into sessions (token_hash, user_id, expires_at, ip, user_agent) values ($1,$2, now() + make_interval(days => $3), $4, $5)`,
    [sha(token), userId, remember ? DAYS : 1, ip, ua.slice(0, 300)])
  reply.setCookie(COOKIE, token, { path: '/', httpOnly: true, sameSite: 'lax', secure: config.secureCookies, ...(remember ? { maxAge: DAYS * 86400 } : {}) })
}

// login attempts per address and per user name
const tries = new Map<string, { n: number; until: number }>()
function limit(key: string, max: number) {
  const now = Date.now()
  if (tries.size > 5000) for (const [k, v] of tries) if (v.until < now) tries.delete(k)
  const t = tries.get(key)
  if (!t || t.until < now) { tries.set(key, { n: 1, until: now + 15 * 60_000 }); return }
  if (++t.n > max) throw new AppError(429, 'Too many attempts. Try again in 15 minutes.')
}

export async function userFromToken(token: string | undefined): Promise<User | undefined> {
  if (!token) return
  return one<User>(pool, `select u.id, u.name, u.username, r.name role, r.permissions, r.all_branches, u.branch_id, b.name branch_name, u.must_change_password
    from sessions s join users u on u.id=s.user_id join roles r on r.id=u.role_id join branches b on b.id=u.branch_id
    where s.token_hash=$1 and s.expires_at > now() and u.is_active`, [sha(token)])
}

const DUMMY = await hashPassword('not-a-real-password')

export default async function auth(app: FastifyInstance) {
  app.addHook('onRequest', async req => {
    if (req.url.startsWith('/api/')) req.user = await userFromToken(req.cookies[COOKIE])
  })

  app.get('/api/setup', async () => ({ needed: !(await one(pool, 'select 1 from users limit 1')) }))
  app.post('/api/setup', async (req, reply) => {
    limit(`setup:${req.ip}`, 10)
    const b = parse(z.object({
      code: f.req('Setup code'), company: f.req('Company name', 120), branch: f.req('First branch name', 80),
      name: f.req('Your name', 120), username: f.req('User name', 60), password: newPassword,
    }), req.body)
    const want = Buffer.from(sha(config.setupCode)), got = Buffer.from(sha(b.code))
    if (!config.setupCode || !timingSafeEqual(want, got)) throw new AppError(403, 'The setup code is not correct')
    const hash = await hashPassword(b.password)
    const id = await tx(async c => {
      await c.query('select pg_advisory_xact_lock(727002)')
      if (await one(c, 'select 1 from users limit 1')) throw new AppError(409, 'Setup is already done. Please sign in.')
      const br = await one(c, `insert into branches (name, code) values ($1, 'B01') returning id`, [b.branch])
      const u = await one(c, `insert into users (name, username, password_hash, role_id, branch_id)
        values ($1,$2,$3,(select id from roles where name='Super Admin'),$4) returning id`, [b.name, b.username, hash, br!.id])
      await c.query(`insert into accounts (name, kind, branch_id) values ($1,'CASH',$2)`, [`Cash Drawer - ${b.branch}`, br!.id])
      await c.query(`insert into settings (key, value) values ('company', $1)`, [JSON.stringify({ name: b.company, currency: 'SAR' })])
      await audit(c, { id: u!.id, branch_id: br!.id }, 'SETUP', 'system', u!.id, 'First setup completed', undefined, req.ip)
      return u!.id as number
    })
    await startSession(reply, id, req.ip, String(req.headers['user-agent'] ?? ''), true)
    return { ok: true }
  })

  app.post('/api/login', async (req, reply) => {
    const b = parse(z.object({ username: f.req('User name', 120), password: z.string().min(1, 'Password is required').max(200), remember: f.bool }), req.body)
    limit(`ip:${req.ip}`, 40)
    limit(`user:${b.username.toLowerCase()}`, 10)
    const u = await one(pool, `select id, password_hash, is_active, branch_id, name from users where lower(username)=lower($1) or (email <> '' and lower(email)=lower($1)) order by (lower(username)=lower($1)) desc limit 1`, [b.username])
    const ok = await checkPassword(b.password, u?.password_hash ?? DUMMY)
    if (!u || !ok || !u.is_active) {
      await audit(pool, null, 'LOGIN_FAILED', 'user', u?.id, `Failed sign-in for "${b.username.slice(0, 60)}"`, undefined, req.ip)
      throw new AppError(401, 'The user name or password is not correct')
    }
    tries.delete(`user:${b.username.toLowerCase()}`)
    await pool.query('update users set last_login_at=now() where id=$1', [u.id])
    await pool.query('delete from sessions where expires_at < now()')
    await startSession(reply, u.id, req.ip, String(req.headers['user-agent'] ?? ''), b.remember)
    await audit(pool, u as any, 'LOGIN', 'user', u.id, `${u.name} signed in`, undefined, req.ip)
    return { ok: true }
  })

  app.post('/api/logout', async (req, reply) => {
    const t = req.cookies[COOKIE]
    if (t) await pool.query('delete from sessions where token_hash=$1', [sha(t)])
    reply.clearCookie(COOKIE, { path: '/' })
    return { ok: true }
  })

  // ---------- forgotten password ----------
  app.post('/api/forgot', async req => {
    const b = parse(z.object({ username: f.req('User name or e-mail', 120) }), req.body)
    limit(`forgot:${req.ip}`, 10)
    limit(`forgot-user:${b.username.toLowerCase()}`, 3)
    const n = await notifySettings(pool)
    const u = await one(pool, `select id, name, email, branch_id from users where is_active and (lower(username)=lower($1) or (email<>'' and lower(email)=lower($1))) order by (lower(username)=lower($1)) desc limit 1`, [b.username])
    // the answer is the same whether or not the account exists
    if (u && isEmail(u.email) && ready(n).email && n.base_url) {
      const token = randomBytes(32).toString('base64url')
      await pool.query(`delete from password_resets where user_id=$1 or expires_at < now()`, [u.id])
      await pool.query(`insert into password_resets (token_hash, user_id, expires_at) values ($1,$2, now() + interval '30 minutes')`, [sha(token), u.id])
      await audit(pool, u as any, 'PASSWORD', 'user', u.id, `${u.name} asked for a password reset link`, undefined, req.ip)
      sendEmail(pool, u.email, 'Set a new password', `Dear ${u.name},\n\nOpen this link within 30 minutes to set a new password:\n${n.base_url}/reset#${token}\n\nIf you did not ask for this, ignore this message. Your password stays as it is.`).catch(e => console.error('reset mail', e.code ?? e.message))
    }
    return { ok: true }
  })
  app.post('/api/reset', async req => {
    limit(`reset:${req.ip}`, 10)
    const b = parse(z.object({ token: z.string().min(20, 'This link is not complete').max(200), password: newPassword }), req.body)
    const hash = await hashPassword(b.password)
    return tx(async c => {
      const r = await one(c, `delete from password_resets p using users u where p.token_hash=$1 and p.expires_at > now() and u.id=p.user_id and u.is_active returning u.id, u.name, u.branch_id`, [sha(b.token)])
      if (!r) throw bad('This link is no longer valid. Ask for a new one.')
      await c.query('update users set password_hash=$2, must_change_password=false where id=$1', [r.id, hash])
      await c.query('delete from sessions where user_id=$1', [r.id])
      await audit(c, r as any, 'PASSWORD', 'user', r.id, `${r.name} set a new password with a reset link`, undefined, req.ip)
      return { ok: true }
    })
  })

  route(app, 'GET', '/me', null, async ({ user }) => {
    const settings = Object.fromEntries((await rows(pool, `select key, value from settings where key in ('company','invoice')`)).map(s => [s.key, s.value]))
    const today = (await one(pool, 'select current_date d'))!.d
    return { user, settings, today, can_send: ready(await notifySettings(pool)) }
  })
  route(app, 'POST', '/me/password', null, async ({ user, body, req }) => {
    const b = parse(z.object({ current: z.string().min(1, 'Enter your current password'), next: newPassword }), body)
    limit(`pw:${user.id}`, 10)
    const u = await one(pool, 'select password_hash from users where id=$1', [user.id])
    if (!(await checkPassword(b.current, u!.password_hash))) throw bad('Your current password is not correct')
    if (b.current === b.next) throw bad('Choose a different password')
    await pool.query('update users set password_hash=$2, must_change_password=false where id=$1', [user.id, await hashPassword(b.next)])
    // sign out every other device
    await pool.query('delete from sessions where user_id=$1 and token_hash<>$2', [user.id, sha(req.cookies[COOKIE]!)])
    await audit(pool, user, 'PASSWORD', 'user', user.id, `${user.name} changed their password`, undefined, req.ip)
  })
  route(app, 'PUT', '/me/profile', null, async ({ user, body }) => {
    const b = parse(z.object({ name: f.req('Name', 120), email: f.text(120), phone: f.text(40) }), body)
    await pool.query('update users set name=$2, email=$3, phone=$4 where id=$1', [user.id, b.name, b.email, b.phone])
  })
  route(app, 'GET', '/me/profile', null, async ({ user }) => one(pool, 'select name, username, email, phone, last_login_at from users where id=$1', [user.id]))
}
