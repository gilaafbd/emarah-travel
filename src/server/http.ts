import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { one, pool, type Db } from './db.ts'

export class AppError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}
export const bad = (m: string) => new AppError(400, m)
export const notFound = (what = 'Record') => new AppError(404, `${what} was not found`)

export type User = {
  id: number; name: string; username: string; role: string; permissions: string[]; all_branches: boolean
  branch_id: number; branch_name: string; must_change_password: boolean
}
export type Ctx = { user: User; q: Record<string, string>; body: any; id: number; req: FastifyRequest; reply: FastifyReply }

export const can = (u: User, p: string) => u.permissions.includes('*') || u.permissions.includes(p)

declare module 'fastify' { interface FastifyRequest { user?: User } }

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE'
/** Register a route that needs a signed-in user and, unless perm is null, one of the given permissions. */
export function route(app: FastifyInstance, method: Method, url: string, perm: string | string[] | null, fn: (c: Ctx) => Promise<unknown>) {
  app.route({
    method, url: `/api${url}`,
    handler: async (req, reply) => {
      const user = req.user
      if (!user) throw new AppError(401, 'Please sign in')
      if (user.must_change_password && !url.startsWith('/me')) throw new AppError(403, 'Set a new password first')
      const need = perm === null ? [] : Array.isArray(perm) ? perm : [perm]
      if (need.length && !need.some(p => can(user, p))) throw new AppError(403, 'You do not have permission for this')
      const p = req.params as Record<string, string>
      let id = 0
      if (p.id !== undefined) {
        id = Number(p.id)
        if (!Number.isSafeInteger(id) || id <= 0) throw notFound()
      }
      const r = await fn({ user, q: req.query as Record<string, string>, body: req.body, id, req, reply })
      return r === undefined && !reply.sent ? { ok: true } : r
    },
  })
}

// ---------- branch scope ----------
/** Branch a list is limited to: the user's own, or for all-branch users the chosen one (null = all). */
export const scopeBranch = (u: User, q: Record<string, string>): number | null =>
  u.all_branches ? (Number(q.branch) || null) : u.branch_id
/** Branch a new record belongs to. */
export async function targetBranch(db: Db, u: User, branchId?: number | null) {
  if (!u.all_branches || !branchId) return u.branch_id
  if (!(await one(db, 'select 1 from branches where id=$1 and is_active', [branchId]))) throw bad('Choose an active branch')
  return branchId
}
export function assertBranch(u: User, branchId: number) {
  if (!u.all_branches && branchId !== u.branch_id) throw notFound()
}

// ---------- values ----------
export const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
export const today = async (db: Db = pool) => (await one(db, 'select current_date d'))!.d as string

const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s
const blankNull = (v: unknown) => (v === '' || v === undefined ? null : v)
export const f = {
  date: z.string().refine(isDate, 'Enter a valid date'),
  dateOpt: z.preprocess(blankNull, z.string().refine(isDate, 'Enter a valid date').nullable()),
  id: z.coerce.number().int().positive(),
  idOpt: z.preprocess(blankNull, z.coerce.number().int().positive().nullable()),
  text: (max = 300) => z.preprocess(v => (v == null ? '' : typeof v === 'number' ? String(v) : v), z.string().trim().max(max)),
  req: (label: string, max = 300) => z.preprocess(v => (v == null ? '' : typeof v === 'number' ? String(v) : v), z.string().trim().min(1, `${label} is required`).max(max)),
  money: z.preprocess(v => (v === '' || v == null ? 0 : v), z.coerce.number().min(0, 'Amount cannot be negative').max(1e11).transform(r2)),
  amount: z.coerce.number().positive('Enter an amount above zero').max(1e11).transform(r2),
  ids: z.array(z.coerce.number().int().positive()).max(10).default([]),
  bool: z.preprocess(v => v === true || v === 'true' || v === 1, z.boolean()),
}
export function parse<T extends z.ZodType>(schema: T, body: unknown): z.output<T> {
  const r = schema.safeParse(body ?? {})
  if (r.success) return r.data
  const i = r.error.issues[0]
  const field = i.path.filter(p => typeof p === 'string').join(' ').replaceAll('_', ' ')
  const generic = /^(Invalid|Expected|Too)/.test(i.message)
  throw bad(generic ? `Check the value of "${field || 'the form'}"` : i.message)
}

/** Small WHERE builder with numbered parameters. */
export class Where {
  parts: string[] = []
  args: unknown[] = []
  add(sql: string, ...vals: unknown[]) {
    let i = 0
    this.parts.push(sql.replace(/\?/g, () => { this.args.push(vals[Math.min(i++, vals.length - 1)]); return `$${this.args.length}` }))
    return this
  }
  when(v: unknown, sql: string, ...vals: unknown[]) { if (v !== undefined && v !== null && v !== '') this.add(sql, ...(vals.length ? vals : [v])); return this }
  toString() { return this.parts.length ? `where ${this.parts.join(' and ')}` : '' }
}
export const like = (s?: string) => (s?.trim() ? `%${s.trim().replace(/[\\%_]/g, m => '\\' + m)}%` : undefined)
export const page = (q: Record<string, string>) => {
  const size = Math.min(Math.max(Number(q.size) || 50, 1), 5000)
  const p = Math.max(Number(q.page) || 1, 1)
  return `limit ${size} offset ${(p - 1) * size}`
}
export const dates = (q: Record<string, string>) => ({
  from: q.from && isDate(q.from) ? q.from : undefined, to: q.to && isDate(q.to) ? q.to : undefined,
})
