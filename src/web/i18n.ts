// Screen language. English is written in the code; Bengali comes from one dictionary (bn.ts), loaded only when it is used.
type Dict = Record<string, string>
let dict: Dict | null = null, active = false
let patterns: [RegExp, string, boolean][] = []
const seen = new Map<string, string>()

export type Lang = 'en' | 'bn'
export const savedLang = (): Lang => { try { return localStorage.getItem('et-lang') === 'bn' ? 'bn' : 'en' } catch { return 'en' } }
export async function loadBengali() {
  if (dict) return
  const d: Dict = (await import('./bn.ts')).default
  // keys with {} stand for sentences that carry a name, number or voucher
  patterns = Object.entries(d).filter(([k]) => k.includes('{}')).sort((a, b) => b[0].length - a[0].length)
    .map(([k, v]) => [new RegExp(`^${k.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replaceAll('{}', '([\\s\\S]+?)')}$`), v, k.replaceAll('{}', ' ').split(/\s+/).filter(w => /[a-z]/i.test(w)).length > 1 || k.includes('"{}"') || /^(Edit|Delete|Remove|by|to|Watching:|Paused:|Quotation \{\}:|\"\{) ?\{?/.test(k)])
  dict = d
}
export async function setLang(l: Lang) {
  if (l === 'bn') await loadBengali()
  active = l === 'bn'
  document.documentElement.lang = l
  try { localStorage.setItem('et-lang', l) } catch { /* private window */ }
}
export const isBengali = () => active
/** Build one part of the screen in its own language, whatever the rest is shown in. */
export function inLang<T>(l: Lang, make: () => T): T {
  const was = active
  active = l === 'bn' && !!dict
  try { return make() } finally { active = was }
}

// 'New {}' must not turn the city New York into something else: with one plain word, the rest has to be a number, a code, a date or a known text
const known = (x: string) => dict![x] !== undefined || /^[\d.,%+-]+$/.test(x) || /^[A-Z][A-Z0-9 /-]*$/.test(x) || /^\d{2} \S+ \d{4}$/.test(x) || /^[A-Z]{2,4}-\d+(, [\d.,]+)?$/.test(x)

function look(s: string): string {
  const hit = dict![s]
  if (hit !== undefined) return hit
  for (const [re, v, strong] of patterns) {
    const m = s.match(re)
    if (m && (strong || m.slice(1).every(known))) { let i = 0; return v.replace(/\{(\d?)\}/g, (_, n) => { const x = m[n ? +n : ++i] ?? ''; return dict![x] ?? x }) }
  }
  // 'Air Ticket AIT-00012' and 'Office Rent, Rent for May': the parts that are known texts change, names and notes stay
  const code = s.match(/^([A-Z][^,]*?) ([A-Z]{2,4}-\d+)$/)
  if (code && dict![code[1]!]) return `${dict![code[1]!]} ${code[2]}`
  const cut = s.indexOf(', ')
  if (cut > 0) { const first = look(s.slice(0, cut)); if (first !== s.slice(0, cut)) return first + s.slice(cut).replace(/, ([^,]+)/g, (all, x) => (dict![x] ? `, ${dict![x]}` : all)) }
  return s
}
/** The text in the current language. What the dictionary does not know (names, numbers, notes) stays as it is. */
export function tr(s: string): string {
  if (!active || !dict || !/[A-Za-z]/.test(s)) return s
  const had = seen.get(s)
  if (had !== undefined) return had
  const [, a, core, b] = s.match(/^(\s*)([\s\S]*?)(\s*)$/)!
  const out = a + look(core) + b
  if (seen.size > 20000) seen.clear()
  seen.set(s, out)
  return out
}
