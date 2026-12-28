// Reader for old Excel 97-2003 (.xls) files: the first sheet's values, nothing else.
import type { Cell } from './sheets.ts'

/** The workbook stream out of the compound file it is stored in. */
function workbook(b: Buffer): Buffer {
  const ss = 1 << b.readUInt16LE(30), ms = 1 << b.readUInt16LE(32), cutoff = b.readUInt32LE(56)
  const sector = (n: number) => b.subarray((n + 1) * ss, (n + 2) * ss)
  const END = 0xfffffffa
  const difat: number[] = []
  for (let i = 0; i < 109; i++) difat.push(b.readUInt32LE(76 + i * 4))
  for (let n = b.readUInt32LE(68), guard = 0; n < END && guard < 1000; guard++) { const s = sector(n); for (let i = 0; i < ss / 4 - 1; i++) difat.push(s.readUInt32LE(i * 4)); n = s.readUInt32LE(ss - 4) }
  const fat: number[] = []
  for (const n of difat) if (n < END) { const s = sector(n); for (let i = 0; i + 4 <= s.length; i += 4) fat.push(s.readUInt32LE(i)) }
  const chain = (start: number, table: number[], get: (n: number) => Buffer) => { const out: Buffer[] = []; for (let n = start, g = 0; n < END && g <= table.length; n = table[n], g++) out.push(get(n)); return Buffer.concat(out) }
  const dir = chain(b.readUInt32LE(48), fat, sector)
  const entries = Array.from({ length: Math.floor(dir.length / 128) }, (_, i) => { const e = dir.subarray(i * 128, i * 128 + 128); return { name: e.subarray(0, Math.max(0, e.readUInt16LE(64) - 2)).toString('utf16le'), type: e[66], start: e.readUInt32LE(116), size: e.readUInt32LE(120) } })
  const wb = entries.find(e => /^(workbook|book)$/i.test(e.name)), root = entries.find(e => e.type === 5)
  if (!wb || !root) throw new Error('no workbook')
  if (wb.size >= cutoff) return chain(wb.start, fat, sector).subarray(0, wb.size)
  const mini = chain(root.start, fat, sector), mfb = chain(b.readUInt32LE(60), fat, sector)
  const mfat = Array.from({ length: mfb.length / 4 }, (_, i) => mfb.readUInt32LE(i * 4))
  return chain(wb.start, mfat, n => mini.subarray(n * ms, (n + 1) * ms)).subarray(0, wb.size)
}

const rk = (v: number) => {
  let n: number
  if (v & 2) n = v >> 2
  else { const t = Buffer.alloc(8); t.writeInt32LE(v & ~3, 4); n = t.readDoubleLE(0) }
  return v & 1 ? n / 100 : n
}
const BUILTIN_DATES = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 36, 45, 46, 47, 50, 57])

export function readXls(file: Buffer): Cell[][] {
  const w = workbook(file)
  type Rec = { id: number; parts: Buffer[]; at: number }
  const recs: Rec[] = []
  for (let p = 0; p + 4 <= w.length;) {
    const id = w.readUInt16LE(p), len = w.readUInt16LE(p + 2), d = w.subarray(p + 4, p + 4 + len)
    if (id === 0x3c && recs.length) recs.at(-1)!.parts.push(d)
    else recs.push({ id, parts: [d], at: p })
    p += 4 + len
  }
  if (recs[0]?.parts[0].readUInt16LE(0) !== 0x0600) throw new Error('not BIFF8')
  if (recs.some(r => r.id === 0x2f)) throw new Error('encrypted')

  // shared strings may break across continue records, where the one-byte / two-byte flag is written again
  const sst: string[] = []
  const table = recs.find(r => r.id === 0xfc)
  if (table) {
    let part = 0, o = 8
    const total = table.parts[0].readUInt32LE(4)
    const room = () => { while (part < table.parts.length && o >= table.parts[part].length) { part++; o = 0 } return part < table.parts.length }
    const u8 = () => { room(); return table.parts[part][o++] }
    const u16 = () => u8() | (u8() << 8), u32 = () => (u16() | (u16() << 16)) >>> 0
    while (sst.length < total && room()) {
      const n = u16()
      let flag = u8()
      const runs = flag & 8 ? u16() : 0, ext = flag & 4 ? u32() : 0
      let s = '', left = n
      while (left > 0 && part < table.parts.length) {
        if (o >= table.parts[part].length) { part++; o = 0; if (part >= table.parts.length) break; flag = table.parts[part][o++] }
        const wide = flag & 1, take = Math.min(left, Math.floor((table.parts[part].length - o) / (wide ? 2 : 1)))
        if (take <= 0) { o = table.parts[part].length; continue }
        s += table.parts[part].subarray(o, o + take * (wide ? 2 : 1)).toString(wide ? 'utf16le' : 'latin1')
        o += take * (wide ? 2 : 1); left -= take
      }
      sst.push(s)
      for (let i = runs * 4 + ext; i > 0; i--) u8()
    }
  }
  const text = (d: Buffer, at: number) => { const n = d.readUInt16LE(at), wide = d[at + 2] & 1; return d.subarray(at + 3, at + 3 + n * (wide ? 2 : 1)).toString(wide ? 'utf16le' : 'latin1') }

  // which cell styles are dates
  const formats = new Map<number, string>(), xf: number[] = []
  for (const r of recs) {
    if (r.id === 0x41e) formats.set(r.parts[0].readUInt16LE(0), text(r.parts[0], 2))
    if (r.id === 0xe0) xf.push(r.parts[0].readUInt16LE(2))
  }
  const isDate = xf.map(f => BUILTIN_DATES.has(f) || /[dy]/i.test((formats.get(f) ?? '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')))
  const base = recs.some(r => r.id === 0x22 && r.parts[0].readUInt16LE(0) === 1) ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)
  const value = (n: number, style: number): Cell => (isDate[style] && n > 0 && n < 2958466 ? new Date(base + Math.round(n * 86400000)) : n)

  const sheet = recs.find(r => r.id === 0x85 && r.parts[0][5] === 0)
  const start = sheet ? recs.findIndex(r => r.at === sheet.parts[0].readUInt32LE(0)) : -1
  if (start < 0) throw new Error('no sheet')
  const out: Cell[][] = []
  const put = (r: number, c: number, v: Cell) => { while (out.length <= r) out.push([]); while (out[r].length <= c) out[r].push(null); out[r][c] = v }
  let pending: [number, number] | null = null
  for (let i = start + 1; i < recs.length && recs[i].id !== 0x0a; i++) {
    const { id, parts: [d] } = recs[i]
    if (id === 0xfd) put(d.readUInt16LE(0), d.readUInt16LE(2), sst[d.readUInt32LE(6)] ?? '')
    else if (id === 0x204) put(d.readUInt16LE(0), d.readUInt16LE(2), text(d, 6))
    else if (id === 0x203) put(d.readUInt16LE(0), d.readUInt16LE(2), value(d.readDoubleLE(6), d.readUInt16LE(4)))
    else if (id === 0x27e) put(d.readUInt16LE(0), d.readUInt16LE(2), value(rk(d.readInt32LE(6)), d.readUInt16LE(4)))
    else if (id === 0xbd) for (let c = d.readUInt16LE(2), o = 4; o + 6 <= d.length - 2; c++, o += 6) put(d.readUInt16LE(0), c, value(rk(d.readInt32LE(o + 2)), d.readUInt16LE(o)))
    else if (id === 0x06) {
      const r = d.readUInt16LE(0), c = d.readUInt16LE(2)
      if (d.readUInt16LE(12) !== 0xffff) put(r, c, value(d.readDoubleLE(6), d.readUInt16LE(4)))
      else if (d[6] === 0) pending = [r, c]
      else if (d[6] === 1) put(r, c, !!d[8])
    } else if (id === 0x207 && pending) { put(pending[0], pending[1], text(d, 0)); pending = null }
  }
  return out
}
