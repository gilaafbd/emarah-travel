import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { api, day, int, money } from '../api.ts'
import { DropFile, Err, Head, label, List, Search, Stats, Tag, toast, useApp } from '../ui.tsx'
import { fromGds, SaleForm } from './sales.tsx'

const watchable = typeof window !== 'undefined' && 'showDirectoryPicker' in window
export function Gds() {
  const { can, today } = useApp()
  const [q, setQ] = useState<any>({ status: 'PENDING' }), [k, bump] = useState(0), [e, setE] = useState(''), [busy, setBusy] = useState(false), [form, setForm] = useState<any>(null), [sel, setSel] = useState<number[]>([]), [watch, setWatch] = useState(''), dir = useRef<any>(null), seen = useRef(new Map<string, number>())
  const reload = () => { bump(x => x + 1); setSel([]) }
  const take = async (files: File[], quiet?: boolean) => {
    let added = 0, found = 0
    const errors: string[] = []
    for (const f of files) try { const r = await api.upload('/gds/import', f); added += r.added; found += r.found } catch (x: any) { errors.push(x.message) }
    if (added) { toast(`${added} new ticket${added > 1 ? 's' : ''} added to the queue`); reload() } else if (found && !quiet) toast('These tickets were already in the queue')
    if (errors.length && !quiet) setE(errors.slice(0, 3).join(' '))
  }
  // read new files in the chosen folder every 15 seconds while this page is open
  useEffect(() => {
    if (!watch) return
    let on = true
    const tick = async () => {
      try {
        const fresh: File[] = []
        for await (const h of dir.current.values()) {
          if (h.kind !== 'file' || !/\.(air|txt|pnr|csv|xlsx|\d+)$/i.test(h.name)) continue
          const f: File = await h.getFile()
          if (seen.current.get(h.name) !== f.lastModified && f.size < 5e6) { seen.current.set(h.name, f.lastModified); fresh.push(f) }
          if (fresh.length >= 50) break
        }
        if (on && fresh.length) await take(fresh, true)
      } catch { if (on) { setWatch(''); setE('The folder can no longer be read. Choose it again.') } }
      if (on) t = setTimeout(tick, 15000)
    }
    let t = setTimeout(tick, 100)
    return () => { on = false; clearTimeout(t) }
  }, [watch])
  return <>
    <Head title="GDS hub" note="Tickets from the GDS wait here. Nothing reaches the accounts until you confirm one and save the sale.">{can('gds.manage') && watchable && (watch ? <button className="btn" onClick={() => setWatch('')}>Stop watching "{watch}"</button> : <button className="btn" onClick={async () => { try { dir.current = await (window as any).showDirectoryPicker(); seen.current.clear(); setWatch(dir.current.name); setE('') } catch { /* closed */ } }}>Watch a folder</button>)}</Head>
    <Err e={e} />
    {can('gds.manage') && <DropFile multiple accept=".air,.txt,.pnr,.csv,.xlsx" busy={busy} text={watch ? `New files in "${watch}" are added by themselves while this page is open.` : 'Amadeus AIR files, or a ticket list in Excel or CSV'} onFile={async f => { setBusy(true); setE(''); await take(f); setBusy(false) }} />}
    <div className="filters"><div className="seg">{[['PENDING', 'Waiting'], ['CONVERTED', 'Confirmed'], ['IGNORED', 'Removed'], ['ALL', 'All']].map(([v, t]) => <button key={v} className={q.status === v ? 'on' : ''} onClick={() => { setQ({ ...q, status: v }); setSel([]) }}>{t}</button>)}</div><Search value={q.search ?? ''} onChange={search => setQ({ ...q, search })} ph="PNR, ticket, passenger, route" /></div>
    <List url="/gds" params={q} reloadKey={k} name="gds" title="GDS queue" extra={sel.length > 0 && <button className="btn slim" onClick={async () => { const restore = q.status === 'IGNORED'; await api.post('/gds/ignore', { ids: sel, restore }); toast(restore ? 'Put back in the queue' : 'Removed from the queue. You can find them under Removed.'); reload() }}>{q.status === 'IGNORED' ? `Put ${sel.length} back` : `Remove ${sel.length} from the queue`}</button>}
      cols={[...(can('gds.manage') && ['PENDING', 'IGNORED'].includes(q.status) ? [{ key: 'pick', title: 'Select', val: () => '', render: (g: any) => <input type="checkbox" aria-label={`Select ${g.ticket_no}`} checked={sel.includes(g.id)} onChange={() => setSel(s => (s.includes(g.id) ? s.filter(x => x !== g.id) : [...s, g.id]))} /> }] : []), { key: 'pnr', title: 'PNR' }, { key: 'ticket_no', title: 'Ticket no', nw: true, render: g => <>{g.ticket_no}{g.doc_type !== 'TICKET' && <span className="sub">{label(g.doc_type)}</span>}</> }, { key: 'passenger', title: 'Passenger' }, { key: 'airline_code', title: 'Airline', render: g => g.airline_name ?? g.airline_code }, { key: 'route', title: 'Route' }, { key: 'issue_date', title: 'Issued', nw: true, render: g => day(g.issue_date) }, { key: 'flight_date', title: 'Flight', nw: true, render: g => day(g.flight_date) }, { key: 'total', title: 'Airline cost', num: true, render: g => <span className="num">{money(g.total)} {g.currency}</span> }, { key: 'source', title: 'Source', render: g => label(g.source) }, { key: 'status', title: 'Status', render: g => (g.sale_id ? <Link to={`/sales/${g.sale_id}`}>{g.invoice_no}</Link> : <Tag s={g.status} />) }]}
      acts={g => (g.status === 'PENDING' && can('sales.create') ? <button className="btn slim main" onClick={() => setForm(g)}>Confirm</button> : null)} empty={<div className="empty"><b>No tickets waiting</b><span>Add AIR files above and they will be listed here.</span></div>}>
      {d => <Stats items={[['Waiting', int(d.summary.pending)], ['Confirmed', int(d.summary.converted)]]} />}</List>
    {form && <SaleForm category={({ REFUND: 'REFUND', VOID: 'VOID', EMD: 'EMD' } as any)[form.doc_type] ?? 'TICKET'} preset={{ ...fromGds(form), sale_date: form.issue_date && form.issue_date <= today ? form.issue_date : today }} onClose={() => setForm(null)} onSaved={reload} />}
  </>
}
