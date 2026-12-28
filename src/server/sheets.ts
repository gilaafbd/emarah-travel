import readExcel from 'read-excel-file/node'
import { bad } from './http.ts'
import { readXls } from './xls.ts'

export type Cell = string | number | boolean | Date | null
export function parseCsv(text: string): string[][] {
  const t = text.replace(/^\uFEFF/, '')
  const first = t.slice(0, t.indexOf('\n') < 0 ? undefined : t.indexOf('\n'))
  const sep = [',', ';', '\t'].map(s => [s, first.split(s).length] as const).sort((a, b) => b[1] - a[1])[0][0]
  const out: string[][] = []
  let row: string[] = [], cell = '', q = false
  for (let i = 0; i < t.length; i++) {
    const ch = t[i]
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { cell += '"'; i++ } else q = false } else cell += ch }
    else if (ch === '"') q = true
    else if (ch === sep) { row.push(cell); cell = '' }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && t[i + 1] === '\n') i++; row.push(cell); out.push(row); row = []; cell = '' }
    else cell += ch
  }
  if (cell || row.length) { row.push(cell); out.push(row) }
  return out.filter(r => r.some(c => c.trim()))
}
/** Many banks call a web page ".xls": take the cells of its tables. */
export function parseHtml(text: string): string[][] {
  const plain = (h: string) => h.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '').replace(/&nbsp;|&#160;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(+n, 0x10ffff))).replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim()
  return [...text.matchAll(/<tr[\s>][\s\S]*?(?=<\/tr>|<tr[\s>]|$)/gi)].map(r => [...r[0].matchAll(/<t[dh](\s[^>]*)?>([\s\S]*?)(?=<\/t[dh]>|<t[dh][\s>]|$)/gi)].map(c => plain(c[2]))).filter(r => r.some(Boolean))
}
/** The file's first bytes decide how it is read, because banks and portals often give files the wrong ending. */
export async function readSheet(buf: Buffer, name: string): Promise<Cell[][]> {
  if (!/\.(csv|txt|xlsx|xls|html?)$/i.test(name)) throw bad('Upload an Excel (.xlsx, .xls) or CSV file')
  const filled = (l: Cell[][]) => l.filter(r => r?.some(c => c !== null && c !== ''))
  try {
    if (buf.subarray(0, 2).toString('latin1') === 'PK') return filled(((await readExcel(buf)) as any)[0].data)
    if (buf.subarray(0, 4).toString('hex') === 'd0cf11e0') return filled(readXls(buf))
    const text = buf[0] === 0xff && buf[1] === 0xfe ? buf.toString('utf16le') : buf.toString('utf8')
    return /<t(able|r)[\s>]/i.test(text.slice(0, 20000)) ? parseHtml(text) : parseCsv(text)
  } catch { throw bad('This file could not be read. Check that it opens in Excel, is not locked with a password, and try again.') }
}
export const num = (v: Cell | undefined): number => {
  if (typeof v === 'number') return v
  const s = String(v ?? '').trim()
  if (!s) return 0
  const n = Number(s.replace(/[^\d.\-()]/g, '').replace(/^\((.*)\)$/, '-$1'))
  return Number.isFinite(n) ? n : 0
}
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
const iso = (y: number, m: number, d: number) => {
  const t = new Date(Date.UTC(y, m - 1, d))
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? t.toISOString().slice(0, 10) : null
}
/** Dates as banks and portals write them. Day comes first unless the year leads. */
export function toDate(v: Cell | undefined): string | null {
  if (v instanceof Date) return v.toISOString().slice(0, 10)
  if (typeof v === 'number' && v > 20000 && v < 80000) return new Date(Date.UTC(1899, 11, 30) + v * 86400000).toISOString().slice(0, 10)
  const s = String(v ?? '').trim()
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/)
  if (m) return iso(+m[1], +m[2], +m[3])
  m = s.match(/^(\d{1,2})[-/. ]?([A-Za-z]{3})[A-Za-z]*[-/. ,]*(\d{2,4})/)
  if (m && MON.includes(m[2].toUpperCase())) return iso(+m[3] < 100 ? 2000 + +m[3] : +m[3], MON.indexOf(m[2].toUpperCase()) + 1, +m[1])
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/)
  if (m) { const y = +m[3] < 100 ? 2000 + +m[3] : +m[3]; return iso(y, +m[2], +m[1]) ?? iso(y, +m[1], +m[2]) }
  return null
}
/** Find the header row and map wanted fields to columns by their usual names. */
export function mapColumns(sheet: Cell[][], want: Record<string, RegExp>) {
  let best = { row: -1, map: {} as Record<string, number>, n: 0 }
  for (let r = 0; r < Math.min(sheet.length, 25); r++) {
    const map: Record<string, number> = {}
    for (const [k, re] of Object.entries(want)) {
      const i = sheet[r].findIndex((c, i) => typeof c === 'string' && re.test(c.trim()) && !Object.values(map).includes(i))
      if (i >= 0) map[k] = i
    }
    const n = Object.keys(map).length
    if (n > best.n) best = { row: r, map, n }
  }
  return best
}
export const digits = (s: unknown) => String(s ?? '').replace(/\D/g, '')
/** Tickets are compared by their 10-digit serial, so 997-1234567890 and 1234567890 are the same document. */
export const ticketKey = (s: unknown) => {
  const d = digits(s)
  return d.length >= 10 ? d.slice(0, 13).slice(-10) : String(s ?? '').trim().toUpperCase()
}
