import { useCallback, useEffect, useRef, useState } from 'react'
import { isBengali } from './i18n.ts'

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
  const [s, set] = useState<{ data?: T; error?: string; loading: boolean; at?: string }>({ loading: !!url }), at = url?.split('?')[0]
  const [n, bump] = useState(0)
  const seq = useRef(0)
  useEffect(() => {
    if (!url) return
    const me = ++seq.current
    set(p => ({ ...p, loading: true }))
    api.get(url).then(data => me === seq.current && set({ data, loading: false, at }), e => me === seq.current && set(p => ({ ...p, error: e.message, loading: false, at })))
  }, [url, n])
  // while another address loads, its place stays empty; only new filters on the same list keep the old rows meanwhile
  return { ...s, ...(s.at !== at && { data: undefined, error: undefined }), reload: useCallback(() => bump(x => x + 1), []) }
}

const nf = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
export const money = (n?: number | null) => nf.format((n ?? 0) || 0)
export const short = (n: number) => (Math.abs(n) >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : Math.abs(n) >= 1e4 ? `${Math.round(n / 1e3)}k` : Math.round(n).toLocaleString('en-US'))
export const int = (n?: number) => (n ?? 0).toLocaleString('en-US')
const BN_MONTHS = ['জানুয়ারি', 'ফেব্রুয়ারি', 'মার্চ', 'এপ্রিল', 'মে', 'জুন', 'জুলাই', 'আগস্ট', 'সেপ্টেম্বর', 'অক্টোবর', 'নভেম্বর', 'ডিসেম্বর']
export const day = (d?: string | null) => (!d ? '' : isBengali() ? `${d.slice(8, 10)} ${BN_MONTHS[+d.slice(5, 7) - 1]} ${d.slice(0, 4)}` : new Date(`${d.slice(0, 10)}T00:00:00`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }))
export const dayMonth = (d: string) => (isBengali() ? `${+d.slice(8, 10)} ${BN_MONTHS[+d.slice(5, 7) - 1]}` : new Date(`${d.slice(0, 10)}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }))
export const when = (d?: string | null) => { if (!d) return ''; const t = new Date(d), two = (n: number) => String(n).padStart(2, '0'); return `${day(`${t.getFullYear()}-${two(t.getMonth() + 1)}-${two(t.getDate())}`)}, ${two(t.getHours())}:${two(t.getMinutes())}` }
export const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
export const addDays = (d: string, n: number) => { const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10) }

const ONES = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen']
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']
const under1000 = (n: number): string => [n >= 100 ? `${ONES[Math.floor(n / 100)]} hundred` : '', n % 100 < 20 ? ONES[n % 100] : [TENS[Math.floor((n % 100) / 10)], ONES[n % 10]].filter(Boolean).join('-')].filter(Boolean).join(' ')
const BN_N = 'শূন্য এক দুই তিন চার পাঁচ ছয় সাত আট নয় দশ এগারো বারো তেরো চৌদ্দ পনেরো ষোলো সতেরো আঠারো উনিশ বিশ একুশ বাইশ তেইশ চব্বিশ পঁচিশ ছাব্বিশ সাতাশ আটাশ উনত্রিশ ত্রিশ একত্রিশ বত্রিশ তেত্রিশ চৌত্রিশ পঁয়ত্রিশ ছত্রিশ সাঁইত্রিশ আটত্রিশ উনচল্লিশ চল্লিশ একচল্লিশ বিয়াল্লিশ তেতাল্লিশ চুয়াল্লিশ পঁয়তাল্লিশ ছেচল্লিশ সাতচল্লিশ আটচল্লিশ উনপঞ্চাশ পঞ্চাশ একান্ন বায়ান্ন তিপ্পান্ন চুয়ান্ন পঞ্চান্ন ছাপ্পান্ন সাতান্ন আটান্ন উনষাট ষাট একষট্টি বাষট্টি তেষট্টি চৌষট্টি পঁয়ষট্টি ছেষট্টি সাতষট্টি আটষট্টি উনসত্তর সত্তর একাত্তর বাহাত্তর তিয়াত্তর চুয়াত্তর পঁচাত্তর ছিয়াত্তর সাতাত্তর আটাত্তর উনআশি আশি একাশি বিরাশি তিরাশি চুরাশি পঁচাশি ছিয়াশি সাতাশি আটাশি উননব্বই নব্বই একানব্বই বিরানব্বই তিরানব্বই চুরানব্বই পঁচানব্বই ছিয়ানব্বই সাতানব্বই আটানব্বই নিরানব্বই'.split(' ')
function wordsBn(n: number) {
  const whole = Math.floor(n + 1e-9), part = Math.round((n - whole) * 100)
  const say = (x: number): string => [[1e7, 'কোটি'], [1e5, 'লক্ষ'], [1e3, 'হাজার'], [100, 'শত']].reduce((o, [v, w]) => { const q = Math.floor(x / (v as number)); x %= v as number; return q ? `${o} ${q > 99 ? say(q) : BN_N[q]} ${w}` : o }, '').concat(x ? ` ${BN_N[x]}` : '').trim()
  return `${say(whole) || 'শূন্য'} রিয়াল${part ? ` ${BN_N[part]} হালালা` : ''} মাত্র`
}
export function words(n: number, unit = 'riyals', cent = 'halalas') {
  if (isBengali()) return wordsBn(n)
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
const download = (data: BlobPart, type: string, name: string) => {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([data], { type }))
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 5000)
}
export async function saveCsv(title: string, columns: { title: string }[], rows: (string | number | null)[][]) {
  // a text that starts like a formula is kept as text when a spreadsheet opens the file
  const q = (v: string | number | null) => { const s = v === null ? '' : typeof v === 'string' && /^[=+\-@\t]/.test(v) && Number.isNaN(Number(v)) ? `'${v}` : String(v); return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s }
  download(`\ufeff${[columns.map(c => c.title), ...rows].map(r => r.map(q).join(',')).join('\r\n')}`, 'text/csv;charset=utf-8', `${title}.csv`)
}
export const saveText = (name: string, text: string) => download(`\ufeff${text}`, 'text/csv;charset=utf-8', name)
/** A mobile number as WhatsApp wants it. Local Saudi (05…) and Bangladeshi (01…) numbers get their country code. */
export function waLink(mobile: string, text: string) {
  let d = (mobile ?? '').replace(/\D/g, '').replace(/^00/, '')
  if (/^05\d{8}$/.test(d)) d = `966${d.slice(1)}`; else if (/^5\d{8}$/.test(d)) d = `966${d}`; else if (/^01\d{9}$/.test(d)) d = `88${d}`
  return d.length >= 10 && !d.startsWith('0') ? `https://wa.me/${d}?text=${encodeURIComponent(text)}` : ''
}
