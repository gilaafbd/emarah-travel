import { createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { api, dayMonth, int, money, qs, saveCsv, saveXlsx, useApi } from './api.ts'
import { tr } from './i18n.ts'

// ---------- app-wide state ----------
export type Lookups = { branches: any[]; airlines: any[]; vendors: any[]; accounts: any[]; heads: any[]; categories: any[]; services: any[]; currencies: any[]; staff: any[] }
export type AppState = { me: any; canSend: { email: boolean; sms: boolean }; settings: any; today: string; look: Lookups; branch: number | ''; setBranch: (b: number | '') => void; reloadLook: () => void; reloadMe: () => void; can: (p: string) => boolean }
export const AppCtx = createContext<AppState>(null as any)
export const useApp = () => useContext(AppCtx)

const listeners = new Set<(m: string) => void>()
export const toast = (m: string) => listeners.forEach(l => l(m))
export function Toasts() {
  const [list, set] = useState<{ id: number; m: string }[]>([])
  useEffect(() => {
    const l = (m: string) => { const id = Math.random(); set(p => [...p.slice(-2), { id, m }]); setTimeout(() => set(p => p.filter(x => x.id !== id)), 4500) }
    listeners.add(l)
    return () => { listeners.delete(l) }
  }, [])
  // the popover layer sits above every open dialog
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => { const el = ref.current; if (!el) return; try { if (el.matches(':popover-open')) el.hidePopover(); if (list.length) el.showPopover() } catch { /* old browser: stays a normal element */ } }, [list])
  return <div className="toasts" ref={ref} popover="manual" role="status" aria-live="polite">{list.map(t => <div className="toast" key={t.id}>{t.m}</div>)}</div>
}

const P: Record<string, string> = {
  plus: 'M12 5v14M5 12h14', mail: 'M4 6h16v12H4zM4 7l8 6 8-6', chat: 'M4 19.5l1.3-4A7.5 7.5 0 1 1 8.4 18.5zM9 10.5h6M9 13.5h4', side: 'M4 5h16v14H4zM9.5 5v14', globe: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17M3.5 12h17M12 3.5c3 2.5 3 14.5 0 17M12 3.5c-3 2.5-3 14.5 0 17', eye: 'M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6M12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5', menu: 'M4 7h16M4 12h16M4 17h16', bell: 'M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20.5h4', sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4', user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8M4.5 20.5a7.5 7.5 0 0 1 15 0',
  print: 'M7 9V4h10v5M7 17H4.5v-6a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v6H17M7 14h10v6H7z', sheet: 'M5 4h14v16H5zM5 9.5h14M5 14.5h14M11 9.5V20', refresh: 'M20 11a8 8 0 1 0-2 6.3M20 5v6h-6', columns: 'M4 5h16v14H4zM9.3 5v14M14.7 5v14', clip: 'M8 12.5l6-6a3 3 0 0 1 4.3 4.3l-7.8 7.8a5 5 0 0 1-7-7L11 4', x: 'M6 6l12 12M18 6L6 18', back: 'M14.5 5.5L8 12l6.5 6.5', up: 'M12 19V6M6 11l6-6 6 6', down: 'M12 5v13M6 13l6 6 6-6',
}
export const Icon = ({ n, size = 18 }: { n: string; size?: number }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={P[n]} /></svg>

// ---------- pieces ----------
export const Head = ({ title, note, children }: { title: ReactNode; note?: ReactNode; children?: ReactNode }) => (
  <div className="head"><div className="grow"><h1>{title}</h1>{note && <p className="noprint">{note}</p>}</div><div className="row noprint">{children}</div></div>
)
export const Stats = ({ items }: { items: [string, ReactNode, ReactNode?, string?][] }) => <dl className="coupon" style={{ margin: 0 }}>{items.map(([k, v, s, c]) => <div key={k}><dt>{k}</dt><dd className={c}>{v}</dd>{s && <small>{s}</small>}</div>)}</dl>
export const Tabs = ({ tabs, value, onChange }: { tabs: [string, ReactNode][]; value: string; onChange: (k: string) => void }) => (
  <div className="tabs" role="tablist">{tabs.map(([k, l]) => <button key={k} role="tab" aria-selected={k === value} className={k === value ? 'on' : ''} onClick={() => onChange(k)}>{l}</button>)}</div>
)
const TONE: Record<string, string> = { PAID: 'good', VERIFIED: 'good', REFUNDED: 'good', CONVERTED: 'good', MATCHED: 'good', ACCEPTED: 'good', COMPLETED: 'good', Done: 'good', Active: 'good', PARTIAL: 'warn', PENDING: 'warn', 'REFUND DUE': 'warn', IN_PROCESS: 'warn', DISPUTED: 'warn', AMOUNT_DIFF: 'warn', Open: 'warn', Declined: 'bad', FAILED: 'bad', SENT: 'good', DUE: 'bad', REJECTED: 'bad', VOIDED: 'bad', ONLY_IN_FILE: 'bad', ONLY_IN_SOFTWARE: 'info', MAILED: 'info' }
const NAME: Record<string, string> = { TICKET: 'Air ticket', REISSUE: 'Reissue', REFUND: 'Refund', VOID: 'Void sale', BAGGAGE: 'Extra baggage', EMD: 'EMD', SERVICE: 'Service', PAID: 'Paid', PARTIAL: 'Partly paid', DUE: 'Unpaid', REFUNDED: 'Refunded', 'REFUND DUE': 'Refund due', VOIDED: 'Voided', PENDING: 'Pending', VERIFIED: 'Verified', REJECTED: 'Rejected', IN_PROCESS: 'In process', COMPLETED: 'Completed', MAILED: 'Emailed', WALK_IN: 'Walk-in', REGULAR: 'Regular', CASH: 'Cash', BANK: 'Bank / online', ONLY_IN_FILE: 'Not in software', ONLY_IN_SOFTWARE: 'Not in statement', AMOUNT_DIFF: 'Amount differs', MATCHED: 'Matched', CONVERTED: 'Confirmed', IGNORED: 'Removed', ACCEPTED: 'Accepted', DISPUTED: 'Disputed', CANCELLED: 'Cancelled', POSTED: 'Posted', ADJUSTMENT: 'Bill adjustment', AMADEUS_AIR: 'Amadeus AIR', SABRE_IUR: 'Sabre IUR', SENT: 'Sent', FAILED: 'Not sent', FILE: 'Excel / CSV', DECREASE: 'Decrease', INCREASE: 'Increase', ISSUED: 'Issued', REISSUED: 'Reissued', 'VOID CHARGE': 'Void charge', DONE: 'Done' }
export const label = (s?: string) => NAME[s ?? ''] ?? s ?? ''
export const Tag = ({ s }: { s?: string }) => (s ? <span className={`tag ${TONE[s] ?? ''}`}>{label(s)}</span> : null)
export const Amt = ({ n, c }: { n?: number; c?: string }) => <span className={`num ${c ?? ((n ?? 0) < 0 ? 'neg' : '')}`}>{money(n)}</span>
export const Err = ({ e }: { e?: string }) => (e ? <div className="alert" role="alert">{e}</div> : null)
export const Empty = ({ title, children }: { title: string; children?: ReactNode }) => <div className="empty"><b>{title}</b>{children}</div>

export function Pop({ button, children, wide }: { button: (p: { onClick: () => void; 'aria-expanded': boolean }) => ReactNode; children: ReactNode; wide?: boolean }) {
  const [open, set] = useState(false), ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const off = (e: Event) => { if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) set(false) }
    document.addEventListener('mousedown', off); document.addEventListener('keydown', off)
    return () => { document.removeEventListener('mousedown', off); document.removeEventListener('keydown', off) }
  }, [open])
  return <div ref={ref} style={{ position: 'relative' }}>{button({ onClick: () => set(o => !o), 'aria-expanded': open })}{open && <div className={`pop ${wide ? 'wide' : ''}`} onClick={e => { if ((e.target as HTMLElement).closest('a,button')) set(false) }}>{children}</div>}</div>
}

export function Dialog({ title, onClose, children, footer, size, dirty }: { title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; size?: 'narrow' | 'huge'; dirty?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null), id = useId()
  const [warn, setWarn] = useState(false)
  useEffect(() => { const d = ref.current!; if (!d.open) d.showModal(); document.body.style.overflow = 'hidden'; return () => { document.body.style.overflow = '' } }, [])
  // what was typed is not thrown away by a stray key press
  const close = () => (dirty && !warn ? setWarn(true) : onClose())
  return createPortal(
    <dialog ref={ref} aria-labelledby={id} onCancel={e => { e.preventDefault(); close() }}>
      <div className="dlg-wrap"><div className={`dlg ${size ?? ''}`}>
        <header><h2 id={id}>{title}</h2><button className="btn bare slim" onClick={close} aria-label="Close"><Icon n="x" /></button></header>
        <div className="body">{warn && <div className="alert warn row"><span className="grow">This form is not saved. Close it anyway?</span><button className="btn slim" onClick={() => setWarn(false)}>Keep editing</button><button className="btn slim bad" onClick={onClose}>Close without saving</button></div>}{children}</div>
        {footer && <footer>{footer}</footer>}
      </div></div>
    </dialog>, document.body)
}
export function Confirm({ title, text, action, onYes, onClose }: { title: string; text: ReactNode; action: string; onYes: () => Promise<unknown>; onClose: () => void }) {
  const [busy, setBusy] = useState(false), [e, setE] = useState('')
  return <Dialog title={title} size="narrow" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn main" disabled={busy} onClick={async () => { setBusy(true); setE(''); try { await onYes(); onClose() } catch (x: any) { setE(x.message); setBusy(false) } }}>{action}</button></>}><p>{text}</p><Err e={e} /></Dialog>
}

// ---------- pickers ----------
export type Opt = { value: any; label: string; note?: string }
export function Combo({ id, value, onChange, options, placeholder, search, picked, disabled, clearable = true, free }: { id?: string; value: any; onChange: (v: any, o?: Opt) => void; options?: Opt[]; placeholder?: string; search?: (s: string) => Promise<Opt[]>; picked?: Opt; disabled?: boolean; clearable?: boolean; free?: boolean }) {
  const [open, setOpen] = useState(false), [text, setText] = useState(''), [hot, setHot] = useState(0), [found, setFound] = useState<Opt[]>([]), [box, setBox] = useState<any>(null), [last, setLast] = useState<Opt | undefined>(picked)
  const ref = useRef<HTMLDivElement>(null), list = useRef<HTMLUListElement>(null), lid = useId()
  const all = search ? found : options ?? []
  const cur = value === '' || value == null ? undefined : all.find(o => o.value === value) ?? (last?.value === value ? last : picked?.value === value ? picked : options?.find(o => o.value === value))
  const shown = useMemo(() => { const s = text.trim().toLowerCase(); return search || !s ? all : all.filter(o => `${o.label} ${tr(o.label)} ${o.note ?? ''}`.toLowerCase().includes(s)) }, [all, text, search])
  useEffect(() => { if (!open || !search) return; let on = true; const t = setTimeout(() => search(text).then(r => on && (setFound(r), setHot(0)), () => {}), 180); return () => { on = false; clearTimeout(t) } }, [open, text])
  useLayoutEffect(() => {
    if (!open) return
    const place = () => { const r = ref.current!.getBoundingClientRect(); const below = innerHeight - r.bottom; setBox(below > 240 || below > r.top ? { left: r.left, top: r.bottom + 4, width: Math.max(r.width, 220), maxHeight: Math.min(270, below - 12) } : { left: r.left, bottom: innerHeight - r.top + 4, width: Math.max(r.width, 220), maxHeight: Math.min(270, r.top - 12) }) }
    place(); addEventListener('scroll', place, true); addEventListener('resize', place)
    return () => { removeEventListener('scroll', place, true); removeEventListener('resize', place) }
  }, [open])
  useEffect(() => { list.current?.children[hot]?.scrollIntoView({ block: 'nearest' }) }, [hot])
  const choose = (o: Opt) => { setLast(o); onChange(o.value, o); setOpen(false); setText('') }
  const done = () => { if (free && open && text.trim()) onChange(text.trim().toUpperCase()); setOpen(false); setText('') }
  const host = ref.current?.closest('dialog') ?? document.body
  return (
    <div className="combo" ref={ref}>
      <input id={id} className="input" role="combobox" aria-expanded={open} aria-controls={lid} aria-autocomplete="list" autoComplete="off" disabled={disabled} placeholder={cur && open ? cur.label : placeholder ?? (free ? '' : 'Choose')}
        value={open ? text : cur ? tr(cur.label) : free ? value ?? '' : ''} onFocus={() => { setOpen(true); setHot(0) }} onClick={() => setOpen(true)} onChange={e => { setText(e.target.value); setHot(0); setOpen(true) }} onBlur={done}
        onKeyDown={e => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setHot(h => Math.min(h + 1, shown.length - 1)) } else if (e.key === 'ArrowUp') { e.preventDefault(); setHot(h => Math.max(h - 1, 0)) }
          else if (e.key === 'Enter' && open) { e.preventDefault(); if (shown[hot] && !(free && text && !shown.length)) choose(shown[hot]); else done() } else if (e.key === 'Escape' && open) { e.preventDefault(); e.stopPropagation(); setOpen(false); setText('') }
        }} />
      {cur && clearable && !disabled ? <button type="button" className="x" tabIndex={-1} aria-label="Clear" onMouseDown={e => e.preventDefault()} onClick={() => { onChange(''); setText('') }}>×</button> : <svg className="caret" width="10" height="7" viewBox="0 0 10 7" aria-hidden="true"><path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" /></svg>}
      {open && box && createPortal(<ul className="combo-list" id={lid} role="listbox" ref={list} style={box}>{shown.slice(0, 200).map((o, i) => <li key={String(o.value)} role="option" aria-selected={i === hot} className={i === hot ? 'hot' : ''} onMouseEnter={() => setHot(i)} onMouseDown={e => { e.preventDefault(); choose(o) }}><span>{o.label}</span>{o.note && <small>{o.note}</small>}</li>)}{!shown.length && <li className="muted" onMouseDown={e => e.preventDefault()}>{free && text ? `Use "${text.toUpperCase()}"` : search && !text ? 'Type a name or mobile number' : 'Nothing found'}</li>}</ul>, host)}
    </div>
  )
}
export function ClientPick({ id, value, onChange, picked, regular, branch }: { id?: string; value: any; onChange: (v: any, o?: Opt) => void; picked?: Opt; regular?: boolean; branch?: any }) {
  const [p, setP] = useState(picked)
  useEffect(() => { if (value && !p) api.get(`/clients-search?id=${value}`).then(r => r.rows[0] && setP({ value: r.rows[0].id, label: r.rows[0].name })) }, [value])
  return <Combo id={id} value={value} picked={p} onChange={onChange} placeholder="Search name, code or mobile" search={async s => (await api.get(`/clients-search${qs({ search: s, regular, branch })}`)).rows.map((c: any) => ({ value: c.id, label: c.name, note: [c.mobile, c.balance ? `${c.balance > 0 ? 'owes' : 'credit'} ${money(Math.abs(c.balance))}` : ''].filter(Boolean).join(', ') }))} />
}
export function Files({ value, onChange, max = 3 }: { value: { id: number; name: string }[]; onChange: (v: { id: number; name: string }[]) => void; max?: number }) {
  const [e, setE] = useState(''), [busy, setBusy] = useState(false), ref = useRef<HTMLInputElement>(null)
  return <div className="row">{value.map(f => <span className="filechip" key={f.id}><span>{f.name}</span><button type="button" aria-label={`Remove ${f.name}`} onClick={() => onChange(value.filter(x => x.id !== f.id))}>×</button></span>)}
    {value.length < max && <button type="button" className="btn slim" disabled={busy} onClick={() => ref.current!.click()}><Icon n="clip" size={16} />{busy ? 'Uploading' : 'Attach file'}</button>}
    <input ref={ref} type="file" hidden accept="image/jpeg,image/png,image/webp,application/pdf" onChange={async ev => { const f = ev.target.files?.[0]; ev.target.value = ''; if (!f) return; setBusy(true); setE(''); try { onChange([...value, await api.upload('/files', f)]) } catch (x: any) { setE(x.message) } setBusy(false) }} />{e && <span className="neg small" role="alert">{e}</span>}</div>
}
export function DropFile({ onFile, accept, text, busy, multiple }: { onFile: (f: File[]) => void; accept: string; text: string; busy?: boolean; multiple?: boolean }) {
  const [over, setOver] = useState(false), ref = useRef<HTMLInputElement>(null)
  return <div className={`drop ${over ? 'over' : ''}`} onDragOver={e => { e.preventDefault(); setOver(true) }} onDragLeave={() => setOver(false)} onDrop={e => { e.preventDefault(); setOver(false); const l = [...e.dataTransfer.files]; if (l.length) onFile(multiple ? l : l.slice(0, 1)) }}>
    <button type="button" className="btn" disabled={busy} onClick={() => ref.current!.click()}>{busy ? 'Reading the file' : multiple ? 'Choose files' : 'Choose file'}</button><span className="muted">{text}</span><input ref={ref} type="file" hidden accept={accept} multiple={multiple} onChange={e => { const l = [...(e.target.files ?? [])]; e.target.value = ''; if (l.length) onFile(l) }} /></div>
}

// ---------- forms ----------
export type Field = { name: string; label?: string; type?: 'text' | 'money' | 'number' | 'date' | 'select' | 'pick' | 'client' | 'area' | 'check' | 'files' | 'section' | 'custom' | 'password' | 'route'; req?: boolean; opts?: Opt[] | ((v: any) => Opt[]); when?: (v: any) => boolean; hint?: ReactNode | ((v: any) => ReactNode); span?: 3 | 4 | 6 | 8 | 12; ph?: string; regular?: boolean; disabled?: boolean; render?: (v: any, set: (p: any) => void) => ReactNode; auto?: string; onPick?: (o: Opt | undefined, set: (p: any) => void) => void }
export function Fields({ fields, v, set }: { fields: Field[]; v: any; set: (patch: any) => void }) {
  const base = useId()
  return <div className="form">{fields.filter(f => !f.when || f.when(v)).map(f => {
    const id = `${base}-${f.name}`, val = v[f.name] ?? '', on = (x: any) => set({ [f.name]: x }), opts = typeof f.opts === 'function' ? f.opts(v) : f.opts ?? []
    if (f.type === 'section') return <div className="sect" key={f.name}>{f.label}</div>
    if (f.type === 'custom') return <div className={`f s${f.span ?? 12}`} key={f.name}>{f.render!(v, set)}</div>
    if (f.type === 'check') return <div className={`f s${f.span ?? 4}`} key={f.name}><label className="check"><input type="checkbox" checked={!!v[f.name]} disabled={f.disabled} onChange={e => on(e.target.checked)} />{f.label}</label>{f.hint && <div className="hint">{typeof f.hint === 'function' ? f.hint(v) : f.hint}</div>}</div>
    const common = { id, className: 'input', disabled: f.disabled, required: f.req }
    return <div className={`f s${f.span ?? 4}`} key={f.name}><label htmlFor={id}>{f.label}{f.req && <span className="req" aria-hidden="true"> *</span>}</label>
      {f.type === 'select' ? <select {...common} value={val} onChange={e => on(e.target.value)}>{!opts.some(o => o.value === '') && !val && <option value="" />}{opts.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
        : f.type === 'pick' ? <Combo id={id} value={val} options={opts} disabled={f.disabled} placeholder={f.ph} onChange={(x, o) => { on(x); f.onPick?.(o, set) }} />
        : f.type === 'client' ? <ClientPick id={id} value={val} regular={f.regular} branch={v.branch_id} onChange={(x, o) => { on(x); f.onPick?.(o, set) }} />
        : f.type === 'area' ? <textarea {...common} value={val} placeholder={f.ph} rows={2} onChange={e => on(e.target.value)} />
        : f.type === 'files' ? <Files value={v[f.name] ?? []} onChange={on} />
        : f.type === 'money' || f.type === 'number' ? <input {...common} className="input num" type="number" inputMode="decimal" step="any" min="0" placeholder={f.ph ?? (f.type === 'money' ? '0.00' : '')} value={val} onWheel={e => e.currentTarget.blur()} onChange={e => on(e.target.value)} />
        : <input {...common} type={f.type === 'date' ? 'date' : f.type === 'password' ? 'password' : 'text'} autoComplete={f.auto ?? 'off'} placeholder={f.ph} value={val} onChange={e => on(e.target.value)} />}
      {f.hint && <div className="hint">{typeof f.hint === 'function' ? f.hint(v) : f.hint}</div>}</div>
  })}</div>
}
export function FormDialog({ title, fields, initial, save, action, done, onClose, onSaved, size, below, patch }: { title: ReactNode; fields: Field[]; initial: any; save: (v: any) => Promise<any>; action: string; done?: string | ((r: any) => string); onClose: () => void; onSaved?: (r: any) => void; size?: 'narrow' | 'huge'; below?: (v: any, set: (p: any) => void) => ReactNode; patch?: (p: any, v: any) => any }) {
  const [v, setV] = useState(initial), [busy, setBusy] = useState(false), [e, setE] = useState(''), [dirty, setDirty] = useState(false)
  const set = (p: any) => { setDirty(true); setV((o: any) => ({ ...o, ...p, ...(patch?.(p, { ...o, ...p }) ?? {}) })) }
  const fid = useId()
  return <Dialog title={title} size={size} dirty={dirty} onClose={onClose} footer={<>{e && <span className="grow"><Err e={e} /></span>}<button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn main" form={fid} disabled={busy}>{busy ? 'Saving' : action}</button></>}>
    <form id={fid} className="stack" onSubmit={async ev => { ev.preventDefault(); setBusy(true); setE(''); try { const r = await save(v); if (done) toast(typeof done === 'string' ? done : done(r)); onSaved?.(r); onClose() } catch (x: any) { setE(x.message); setBusy(false) } }}><Fields fields={fields} v={v} set={set} />{below?.(v, set)}</form>
  </Dialog>
}

// ---------- filters ----------
export function DateRange({ from, to, onChange }: { from: string; to: string; onChange: (p: { from: string; to: string }) => void }) {
  return <div className="dates"><input type="date" aria-label="From date" value={from} max={to || undefined} onChange={e => onChange({ from: e.target.value, to: to && e.target.value > to ? e.target.value : to })} /><span className="muted">to</span><input type="date" aria-label="To date" value={to} min={from || undefined} onChange={e => onChange({ from, to: e.target.value })} /></div>
}
export function Search({ value, onChange, ph }: { value: string; onChange: (s: string) => void; ph: string }) {
  const [t, setT] = useState(value)
  useEffect(() => { const x = setTimeout(() => t !== value && onChange(t), 300); return () => clearTimeout(x) }, [t])
  return <div className="field wide"><input type="search" aria-label={ph} placeholder={ph} value={t} onChange={e => setT(e.target.value)} /></div>
}
export const Pick = ({ value, onChange, opts, ph }: { value: any; onChange: (v: any) => void; opts: Opt[]; ph: string }) => <div className="field"><Combo value={value} onChange={onChange} options={opts} placeholder={ph} /></div>

// ---------- tables ----------
export type Col<T = any> = { key: string; title: string; num?: boolean; int?: boolean; render?: (r: T) => ReactNode; val?: (r: T) => string | number | null; total?: boolean; off?: boolean; nw?: boolean }
const cell = (c: Col, r: any) => (c.val ? c.val(r) : c.num ? Number(r[c.key] ?? 0) : r[c.key] ?? '')
export function Table({ name, title, cols, rows, loading, empty, acts, onRow, totals, all, extra, footer, bare }: { name: string; title: string; cols: Col[]; rows?: any[]; loading?: boolean; empty?: ReactNode; acts?: (r: any) => ReactNode; onRow?: (r: any) => void; totals?: Record<string, number>; all?: () => Promise<any[]>; extra?: ReactNode; footer?: ReactNode; bare?: boolean }) {
  const key = `et-cols-${name}`
  const [off, setOff] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem(key)!) ?? cols.filter(c => c.off).map(c => c.key) } catch { return cols.filter(c => c.off).map(c => c.key) } })
  const [busy, setBusy] = useState(false)
  const flip = (k: string) => { const n = off.includes(k) ? off.filter(x => x !== k) : [...off, k]; setOff(n); try { localStorage.setItem(key, JSON.stringify(n)) } catch { /* private window */ } }
  const show = cols.filter(c => !off.includes(c.key)), sums = cols.some(c => c.total)
  const sum = (c: Col) => totals?.[c.key] ?? (rows ?? []).reduce((s, r) => s + Number(cell(c, r) || 0), 0)
  return <div className="panel">
    {!bare && <div className="tools"><div className="grow row">{extra}</div>
      {cols.length > 6 && <Pop button={p => <button className="btn slim" {...p}><Icon n="columns" size={16} />Columns</button>}>{cols.map(c => <label key={c.key}><input type="checkbox" checked={!off.includes(c.key)} onChange={() => flip(c.key)} />{c.title}</label>)}</Pop>}
      <Pop button={p => <button className="btn slim" disabled={busy || !rows?.length} {...p}><Icon n="sheet" size={16} />{busy ? 'Preparing' : 'Export'}</button>}>{([['Excel file', saveXlsx], ['CSV file', saveCsv]] as const).map(([t, save]) => <button key={t} onClick={async () => { setBusy(true); try { const list = all ? await all() : rows!; const use = show.filter(c => c.title && c.key !== 'pick'); await save(title, use.map(c => ({ title: tr(c.title), num: c.num })), list.map(r => use.map(c => { const v = cell(c, r); return typeof v === 'string' ? tr(v) : v }))) } catch (e: any) { toast(e.message) } setBusy(false) }}>{t}</button>)}</Pop>
      <button className="btn slim" disabled={!rows?.length} onClick={() => print()}><Icon n="print" size={16} />Print</button></div>}
    <div className={`tbl ${loading && rows ? 'busy' : ''}`}>{rows && !rows.length ? empty ?? <Empty title="Nothing here yet" /> : !rows ? <div className="empty">{loading ? 'Loading' : ''}</div> : <table>
      <thead><tr>{show.map(c => <th key={c.key} className={c.num || c.int ? 'n' : ''}>{c.title}</th>)}{acts && <th className="acts"><span className="vh">Actions</span></th>}</tr></thead>
      <tbody>{rows.map((r, i) => <tr key={r.id ?? i} className={onRow ? 'link' : ''} onClick={onRow ? e => { if (!(e.target as HTMLElement).closest('a,button,input,label')) onRow(r) } : undefined}>{show.map(c => <td key={c.key} className={`${c.num || c.int ? 'n' : ''} ${c.nw ? 'nw' : ''}`}>{c.render ? c.render(r) : c.num ? <Amt n={r[c.key]} /> : c.int ? int(r[c.key]) : r[c.key]}</td>)}{acts && <td className="acts">{acts(r)}</td>}</tr>)}</tbody>
      {sums && <tfoot><tr>{show.map((c, i) => <td key={c.key} className={c.num || c.int ? 'n' : ''}>{c.total ? (c.int ? int(sum(c)) : money(sum(c))) : i === 0 ? (totals ? 'Total' : 'Total on this page') : ''}</td>)}{acts && <td className="acts" />}</tr></tfoot>}
    </table>}</div>{footer}
  </div>
}
/** A table that pages through a server list. */
export function List({ url, params, size = 50, children, ...t }: { url: string; params: Record<string, any>; size?: number; children?: (d: any) => ReactNode; reloadKey?: number } & Omit<Parameters<typeof Table>[0], 'rows' | 'loading' | 'all' | 'footer'>) {
  const { branch } = useApp()
  const q = { branch, ...params }, k = JSON.stringify(q)
  const [page, setPage] = useState(1)
  useEffect(() => setPage(1), [k])
  const d = useApi(`${url}${qs({ ...q, page, size, _: (t as any).reloadKey })}`)
  const total = d.data?.total ?? d.data?.rows?.length ?? 0, pages = Math.ceil(total / size)
  return <><Err e={d.data ? undefined : d.error} />{d.data && children?.(d.data)}<Table {...t} rows={d.data?.rows} loading={d.loading} all={async () => (await api.get(`${url}${qs({ ...q, page: 1, size: 5000 })}`)).rows}
    footer={pages > 1 ? <div className="pager"><span className="muted grow">{int(total)} records</span><button className="btn slim" disabled={page <= 1} onClick={() => setPage(p => p - 1)}>Previous</button><span>Page {page} of {pages}</span><button className="btn slim" disabled={page >= pages} onClick={() => setPage(p => p + 1)}>Next</button></div> : undefined} /></>
}

// ---------- charts: one hue, because length carries the value ----------
export const HBars = ({ rows, sub }: { rows: { name: string; n: number; note?: string }[]; sub?: (r: any) => string }) => {
  const max = Math.max(...rows.map(r => r.n), 1), sum = rows.reduce((s, r) => s + r.n, 0) || 1
  return <div className="bars">{rows.map(r => <div className="hbar" key={r.name} title={`${r.name}: ${money(r.n)} (${(r.n / sum * 100).toFixed(1)}%)`}><span>{r.name}</span><span className="track"><i style={{ width: `${Math.max(0, r.n) / max * 100}%` }} /></span><span className="num right">{sub ? sub(r) : money(r.n)}</span></div>)}</div>
}
export function Columns({ data }: { data: { date: string; sales: number; profit: number }[] }) {
  const [hot, setHot] = useState<number | null>(null)
  const W = 760, H = 190, L = 44, B = 22, max = Math.max(...data.map(d => d.sales), 1)
  const step = [1, 2, 2.5, 5, 10].map(m => m * 10 ** Math.floor(Math.log10(max / 3 || 1))).find(s => max / s <= 4) ?? max, top = Math.ceil(max / step) * step
  const x = (i: number) => L + (W - L) * i / data.length, w = (W - L) / data.length, y = (n: number) => 8 + (H - B - 8) * (1 - Math.max(0, n) / top)
  const every = Math.ceil(data.length / 8), h = hot === null ? null : data[hot]
  return <div className="plot" onMouseLeave={() => setHot(null)}><svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`Sales by day, highest ${money(max)}`}>
    {Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step).map(t => <line key={t} x1={L} x2={W} y1={y(t)} y2={y(t)} stroke="var(--line)" vectorEffect="non-scaling-stroke" />)}
    {data.map((d, i) => <g key={d.date}><rect className="b" x={x(i) + Math.min(w * .15, 4)} width={Math.min(w - Math.min(w * .3, 8), 34)} y={y(d.sales)} height={H - B - y(d.sales)} rx="2" opacity={hot === null || hot === i ? 1 : .5} /><rect className="hit" x={x(i)} width={w} y={0} height={H} onMouseEnter={() => setHot(i)} /></g>)}</svg>
    {Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step).map(t => <span key={t} className="muted small num" style={{ position: 'absolute', left: 0, top: `${y(t) / H * 100}%`, transform: 'translateY(-50%)' }}>{t >= 1000 ? `${t / 1000}k` : t}</span>)}
    {data.map((d, i) => i % every === 0 && <span key={d.date} className="muted small" style={{ position: 'absolute', left: `${(x(i) + Math.min(w, 38) / 2) / W * 100}%`, bottom: -4, transform: 'translateX(-50%)', whiteSpace: 'nowrap' }}>{dayMonth(d.date)}</span>)}
    {h && <div className="tip" style={{ left: `${Math.min(88, Math.max(14, (x(hot!) + w / 2) / W * 100))}%`, top: `${y(h.sales) / H * 100}%` }}>{dayMonth(h.date)}: {money(h.sales)}, profit {money(h.profit)}</div>}</div>
}
export const opt = (l: any[], note?: (x: any) => string): Opt[] => l.map(x => ({ value: x.id, label: x.name, note: note?.(x) }))
