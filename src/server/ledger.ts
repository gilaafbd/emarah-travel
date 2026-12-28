import { one, rows, type Db } from './db.ts'
import { AppError, bad, r2, type User } from './http.ts'

export type Line = { e: 'HEAD' | 'CLIENT' | 'VENDOR' | 'ACCOUNT'; id: number; dr?: number; cr?: number }
export type Posting = {
  voucher: string; date: string; branchId: number; module: string; type?: string
  refTable?: string; refId?: number; narration?: string; reference?: string; userId: number
}

/** Write one balanced journal. Negative sides are moved across, zero lines dropped. Returns its id, or null when nothing moved. */
export async function post(c: Db, p: Posting, lines: Line[]): Promise<number | null> {
  const clean = lines.map(l => {
    const n = r2((l.dr ?? 0) - (l.cr ?? 0))
    return { ...l, dr: n > 0 ? n : 0, cr: n < 0 ? -n : 0 }
  }).filter(l => l.dr || l.cr)
  if (!clean.length) return null
  if (r2(clean.reduce((s, l) => s + l.dr - l.cr, 0)) !== 0) throw new Error(`unbalanced posting for ${p.voucher}`)
  const j = await one(c, `insert into journals (voucher_no, jdate, branch_id, module, txn_type, ref_table, ref_id, narration, reference_no, created_by)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
    [p.voucher, p.date, p.branchId, p.module, p.type ?? '', p.refTable ?? '', p.refId ?? null, p.narration ?? '', p.reference ?? '', p.userId])
  for (const l of clean)
    await c.query('insert into journal_lines (journal_id, entity, entity_id, debit, credit) values ($1,$2,$3,$4,$5)', [j!.id, l.e, l.id, l.dr, l.cr])
  return j!.id
}

export const voidJournal = (c: Db, id: number | null, userId: number) =>
  id ? c.query('update journals set voided_at=now(), voided_by=$2 where id=$1 and voided_at is null', [id, userId]) : Promise.resolve()

export async function head(c: Db, key: string): Promise<number> {
  const h = await one(c, 'select id from heads where system_key=$1', [key])
  if (!h) throw new Error(`system head ${key} is missing`)
  return h.id
}

export async function nextNo(c: Db, prefix: string, width = 5): Promise<string> {
  const r = await one(c, 'insert into voucher_seq (prefix, last) values ($1, 1) on conflict (prefix) do update set last = voucher_seq.last + 1 returning last', [prefix])
  return `${prefix}-${String(r!.last).padStart(width, '0')}`
}

/** Debit minus credit of one party or account. Clients: + means they owe us. Vendors: - means we owe them. */
export async function balance(c: Db, entity: Line['e'], id: number, before?: string, branchId?: number | null) {
  const r = await one(c, `select coalesce(sum(debit-credit),0) b from v_ledger where entity=$1 and entity_id=$2
    and ($3::date is null or jdate < $3) and ($4::int is null or branch_id=$4)`, [entity, id, before ?? null, branchId ?? null])
  return r!.b as number
}

/** A cash drawer or bank account the user may post to, checked against the payment method. */
export async function useAccount(c: Db, u: User, id: number | null | undefined, method?: 'CASH' | 'BANK', branchId?: number) {
  if (!id) throw bad(method === 'BANK' ? 'Choose the bank account' : 'Choose the cash account')
  const a = await one(c, 'select * from accounts where id=$1 and is_active', [id])
  if (!a) throw bad('That account is not active')
  if (!u.all_branches && a.branch_id !== u.branch_id) throw new AppError(403, 'That account belongs to another branch')
  if (method && (method === 'CASH') !== (a.kind === 'CASH')) throw bad(method === 'CASH' ? 'Choose a cash account' : 'Choose a bank account')
  // notes and coins go into the drawer of the branch that took them; a bank account may be shared
  if (branchId && a.kind === 'CASH' && a.branch_id !== branchId) throw bad('Choose a cash drawer of the same branch as this entry')
  return a as { id: number; name: string; kind: string; branch_id: number }
}

export async function audit(c: Db, u: { id: number; branch_id: number } | null, action: string, entity: string, entityId: unknown, summary: string, detail?: unknown, ip?: string) {
  await c.query('insert into audit_logs (user_id, branch_id, action, entity, entity_id, summary, detail, ip) values ($1,$2,$3,$4,$5,$6,$7,$8)',
    [u?.id ?? null, u?.branch_id ?? null, action, entity, String(entityId ?? ''), summary, detail === undefined ? null : JSON.stringify(detail), ip ?? null])
}

/** Attach uploaded files to a record. Only the uploader's own, still unattached files are taken. */
export async function linkFiles(c: Db, u: User, ids: number[], entity: string, entityId: number) {
  if (ids.length) await c.query('update files set entity=$1, entity_id=$2 where id = any($3) and uploaded_by=$4 and entity_id is null', [entity, entityId, ids, u.id])
}
export const filesOf = (c: Db, entity: string, id: number) =>
  rows(c, 'select id, name, mime, size from files where entity=$1 and entity_id=$2 order by id', [entity, id])

/** Foreign-currency part of a receipt: both sides are stored, the base amount is what gets posted. */
export function foreign(b: { currency?: string; fx_rate?: number; fx_amount?: number }, base: number) {
  if (!b.currency || !b.fx_amount) return { currency: null, fx_rate: null, fx_amount: null }
  if (!b.fx_rate) throw bad('Enter the exchange rate')
  if (Math.abs(b.fx_amount * b.fx_rate - base) > Math.max(1, base * 0.01)) throw bad('The foreign amount and rate do not match the received amount')
  return { currency: b.currency, fx_rate: b.fx_rate, fx_amount: b.fx_amount }
}
