// Reads new GDS files from one folder of this computer every 15 seconds, on whatever page the user is.
import { useEffect, useState } from 'react'
import { api } from './api.ts'

export const canWatch = typeof window !== 'undefined' && 'showDirectoryPicker' in window
type State = { name: string; paused: boolean; added: number; error: string }
let s: State = { name: '', paused: false, added: 0, error: '' }, dir: any = null, timer: ReturnType<typeof setTimeout> | undefined
const subs = new Set<() => void>()
const set = (p: Partial<State>) => { s = { ...s, ...p }; subs.forEach(f => f()) }

// the chosen folder is remembered by this browser; Chrome asks once more after a restart
const store = <T,>(mode: 'readonly' | 'readwrite', run: (o: IDBObjectStore) => IDBRequest): Promise<T> => new Promise((ok, no) => {
  const r = indexedDB.open('emarah-travel', 1)
  r.onupgradeneeded = () => r.result.createObjectStore('kv')
  r.onerror = () => no(r.error)
  r.onsuccess = () => { const q = run(r.result.transaction('kv', mode).objectStore('kv')); q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error) }
})
const mark = () => { try { return Number(localStorage.getItem(`et-gds-${s.name}`)) || 0 } catch { return 0 } }

export async function sendFiles(files: File[]) {
  let added = 0, found = 0
  const errors: string[] = []
  for (const f of files) try { const r = await api.upload('/gds/import', f); added += r.added; found += r.found } catch (x: any) { errors.push(x.message) }
  return { added, found, errors }
}
async function tick() {
  clearTimeout(timer)
  if (!dir || s.paused) return
  try {
    const since = mark(), fresh: File[] = []
    for await (const h of dir.values()) {
      if (h.kind !== 'file' || !/\.(air|txt|pnr|iur|fil|dat|csv|xlsx?|\d+)$/i.test(h.name)) continue
      const f: File = await h.getFile()
      if (f.lastModified > since && f.size < 5e6) fresh.push(f)
    }
    fresh.sort((a, b) => a.lastModified - b.lastModified)
    const batch = fresh.slice(0, 50)
    if (batch.length) {
      const r = await sendFiles(batch)
      // files of one moment stay together, so none is skipped at the edge of a batch
      const edge = fresh[batch.length]?.lastModified === batch.at(-1)!.lastModified ? batch.at(-1)!.lastModified - 1 : batch.at(-1)!.lastModified
      try { localStorage.setItem(`et-gds-${s.name}`, String(Math.max(edge, since + 1))) } catch { /* private window */ }
      if (r.added) set({ added: s.added + r.added })
    }
  } catch { set({ paused: true, error: 'The folder can no longer be read. Choose it again.' }) }
  timer = setTimeout(tick, 15000)
}
export async function chooseFolder() {
  let d: any
  try { d = await (window as any).showDirectoryPicker({ id: 'gds' }) } catch { return }
  dir = d
  set({ name: d.name, paused: false, error: '', added: 0 })
  store('readwrite', o => o.put(d, 'gds-dir')).catch(() => {})
  tick()
}
export async function resumeFolder() {
  if (dir && (await dir.requestPermission({ mode: 'read' })) === 'granted') { set({ paused: false, error: '' }); tick() }
}
export function stopFolder() { clearTimeout(timer); dir = null; set({ name: '', paused: false, error: '' }); store('readwrite', o => o.delete('gds-dir')).catch(() => {}) }
export async function restoreFolder() {
  if (!canWatch || dir) return
  try {
    const d: any = await store('readonly', o => o.get('gds-dir'))
    if (!d) return
    dir = d
    const ok = (await d.queryPermission({ mode: 'read' })) === 'granted'
    set({ name: d.name, paused: !ok })
    if (ok) tick()
  } catch { /* nothing remembered */ }
}
export function useWatch() {
  const [, f] = useState(0)
  useEffect(() => { const g = () => f(x => x + 1); subs.add(g); return () => { subs.delete(g) } }, [])
  return s
}
