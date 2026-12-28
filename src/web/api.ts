import { useCallback, useEffect, useRef, useState } from 'react'

export class ApiError extends Error { status: number; constructor(s: number, m: string) { super(m); this.status = s } }
async function handle(r: Response) {
  let b: any = null
  try { b = await r.json() } catch { /* empty */ }
  if (!r.ok) {
    if (r.status === 401 && !r.url.includes('/api/login')) window.dispatchEvent(new Event('et-signed-out'))
    throw new ApiError(r.status, b?.error ?? 'The server could not be reached. Please try again.')
  }
  return b
}
const send = (method: string) => async (url: string, body?: unknown) => {
  try {
    return await handle(await fetch(`/api${url}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) }))
  } catch (e) { if (e instanceof ApiError) throw e; throw new ApiError(0, 'No connection to the server. Check your internet and try again.') }
}
export const api = {
  get: send('GET'), post: send('POST'), put: send('PUT'), del: send('DELETE'),
  upload: async (url: string, file: File, fields: Record<string, string> = {}) => {
    const d = new FormData()
    for (const [k, v] of Object.entries(fields)) d.append(k, v)
    d.append('file', file)
    return handle(await fetch(`/api${url}`, { method: 'POST', body: d }))
  },
}
export const qs = (p: Record<string, unknown>) => {
  const s = new URLSearchParams()
  for (const [k, v] of Object.entries(p)) if (v !== undefined && v !== null && v !== '' && v !== false) s.set(k, v === true ? '1' : String(v))
  const t = s.toString()
  return t ? `?${t}` : ''
}
/** Load a URL and keep the last answer on screen while the next one loads. */
export function useApi<T = any>(url: string | null) {
  const [s, set] = useState<{ data?: T; error?: string; loading: boolean }>({ loading: !!url })
  const [n, bump] = useState(0)
  const seq = useRef(0)
  useEffect(() => {
    if (!url) return
    const me = ++seq.current
    set(p => ({ ...p, loading: true }))
    api.get(url).then(data => me === seq.current && set({ data, loading: false }), e => me === seq.current && set(p => ({ ...p, error: e.message, loading: false })))
  }, [url, n])
  return { ...s, reload: useCallback(() => bump(x => x + 1), []) }
}

const nf = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
export const money = (n?: number | null) => nf.format((n ?? 0) || 0)
export const short = (n: number) => (Math.abs(n) >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : Math.abs(n) >= 1e4 ? `${Math.round(n / 1e3)}k` : Math.round(n).toLocaleString('en-US'))
export const int = (n?: number) => (n ?? 0).toLocaleString('en-US')
export const day = (d?: string | null) => (d ? new Date(`${d.slice(0, 10)}T00:00:00`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '')
export const when = (d?: string | null) => (d ? new Date(d).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '')
export const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
export const addDays = (d: string, n: number) => { const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10) }

const ONES = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen']
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']
const under1000 = (n: number): string => [n >= 100 ? `${ONES[Math.floor(n / 100)]} hundred` : '', n % 100 < 20 ? ONES[n % 100] : [TENS[Math.floor((n % 100) / 10)], ONES[n % 10]].filter(Boolean).join('-')].filter(Boolean).join(' ')
export function words(n: number, unit = 'riyals', cent = 'halalas') {
  const whole = Math.floor(n + 1e-9), part = Math.round((n - whole) * 100)
  const out: string[] = []
  let x = whole
  for (const [v, w] of [[1e9, 'billion'], [1e6, 'million'], [1e3, 'thousand']] as const) if (x >= v) { out.push(`${under1000(Math.floor(x / v))} ${w}`); x %= v }
  if (x) out.push(under1000(x))
  const t = `${out.join(' ') || 'zero'} ${unit}${part ? ` and ${under1000(part)} ${cent}` : ''} only`
  return t[0].toUpperCase() + t.slice(1)
}
export async function saveXlsx(title: string, columns: { title: string; num?: boolean }[], rows: (string | number | null)[][]) {
  const r = await fetch('/api/export/xlsx', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title, columns, rows }) })
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? 'The file could not be made')
  const a = document.createElement('a')
  a.href = URL.createObjectURL(await r.blob())
  a.download = `${title}.xlsx`
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 5000)
}
