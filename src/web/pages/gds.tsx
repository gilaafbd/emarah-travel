import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api, day, int, money } from '../api.ts'
import { DropFile, Err, Head, label, List, Search, Stats, Tag, toast, useApp } from '../ui.tsx'
import { canWatch, chooseFolder, resumeFolder, sendFiles, stopFolder, useWatch } from '../gds-watch.ts'
import { BulkForm, fromGds, SaleForm } from './sales.tsx'

const KIND: Record<string, string> = { REFUND: 'REFUND', VOID: 'VOID', EMD: 'EMD', REISSUE: 'REISSUE' }
export function Gds() {
  const { can, today } = useApp(), w = useWatch()
  const [q, setQ] = useState<any>({ status: 'PENDING' }), [k, bump] = useState(0), [e, setE] = useState(''), [busy, setBusy] = useState(false), [form, setForm] = useState<any>(null), [sel, setSel] = useState<any[]>([]), [group, setGroup] = useState<any[] | null>(null)
  const reload = () => { bump(x => x + 1); setSel([]) }
  useEffect(() => { if (w.added) reload() }, [w.added])
  const take = async (files: File[]) => {
    setBusy(true); setE('')
    const r = await sendFiles(files)
    if (r.added) { toast(`${r.added} new ticket${r.added > 1 ? 's' : ''} added to the queue`); reload() } else if (r.found) toast('These tickets were already in the queue')
    if (r.errors.length) setE(r.errors.slice(0, 3).join(' '))
    setBusy(false)
  }
  const has = (g: any) => sel.some(x => x.id === g.id), flip = (g: any) => setSel(l => (has(g) ? l.filter(x => x.id !== g.id) : [...l, g]))
  const oneTrip = sel.length > 1 && sel.every(g => g.doc_type === 'TICKET' && g.pnr === sel[0].pnr && g.status === 'PENDING')
  return <>
    <Head title="GDS hub" note="Tickets from the GDS wait here. Nothing reaches the accounts until you confirm one and save the sale.">{can('gds.manage') && canWatch && (!w.name ? <button className="btn" onClick={chooseFolder}>Watch a folder</button> : <>{w.paused && <button className="btn main" onClick={resumeFolder}>Go on watching</button>}<button className="btn" onClick={stopFolder}>Stop watching</button></>)}</Head>
    <Err e={e || w.error} />
    {can('gds.manage') && <DropFile multiple accept=".air,.txt,.pnr,.iur,.fil,.dat,.csv,.xlsx,.xls" busy={busy} text={w.name && !w.paused ? `New files in the folder "${w.name}" are added by themselves while this software is open in the browser.` : 'Amadeus AIR files, Sabre IUR files, or a ticket list in Excel or CSV'} onFile={take} />}
    <div className="filters"><div className="seg">{[['PENDING', 'Waiting'], ['CONVERTED', 'Confirmed'], ['IGNORED', 'Removed'], ['ALL', 'All']].map(([v, t]) => <button key={v} className={q.status === v ? 'on' : ''} onClick={() => { setQ({ ...q, status: v }); setSel([]) }}>{t}</button>)}</div><Search value={q.search ?? ''} onChange={search => setQ({ ...q, search })} ph="PNR, ticket, passenger, route" /></div>
    <List url="/gds" params={q} reloadKey={k} name="gds" title="GDS queue" extra={can('gds.manage') && ['PENDING', 'IGNORED'].includes(q.status) && <>{sel.length > 0 && <button className="btn slim" onClick={() => setSel([])}>Clear selection</button>}{oneTrip && can('sales.create') && <button className="btn slim main" onClick={() => setGroup(sel)}>Confirm {sel.length} as one group</button>}{sel.length > 0 && <button className="btn slim" onClick={async () => { const restore = q.status === 'IGNORED'; await api.post('/gds/ignore', { ids: sel.map(g => g.id), restore }); toast(restore ? 'Put back in the queue' : 'Removed from the queue. You can find them under Removed.'); reload() }}>{q.status === 'IGNORED' ? `Put ${sel.length} back` : `Remove ${sel.length} from the queue`}</button>}</>}
      cols={[...(can('gds.manage') && ['PENDING', 'IGNORED'].includes(q.status) ? [{ key: 'pick', title: 'Select', val: () => '', render: (g: any) => <input type="checkbox" aria-label={`Select ${g.ticket_no}`} checked={has(g)} onChange={() => flip(g)} /> }] : []), { key: 'pnr', title: 'PNR' }, { key: 'ticket_no', title: 'Ticket no', nw: true, render: g => <>{g.ticket_no}{g.doc_type !== 'TICKET' && <span className="sub">{label(g.doc_type)}</span>}</> }, { key: 'passenger', title: 'Passenger' }, { key: 'airline_code', title: 'Airline', render: g => g.airline_name ?? g.airline_code }, { key: 'route', title: 'Route' }, { key: 'issue_date', title: 'Issued', nw: true, render: g => day(g.issue_date) }, { key: 'flight_date', title: 'Flight', nw: true, render: g => day(g.flight_date) }, { key: 'total', title: 'Airline cost', num: true, render: g => <span className="num">{money(g.total)} {g.currency}</span> }, { key: 'source', title: 'Source', render: g => label(g.source) }, { key: 'status', title: 'Status', render: g => (g.sale_id ? <Link to={`/sales/${g.sale_id}`}>{g.invoice_no}</Link> : <Tag s={g.status} />) }]}
      acts={g => (g.status === 'PENDING' && can('sales.create') ? <button className="btn slim main" onClick={() => setForm(g)}>Confirm</button> : null)} empty={<div className="empty"><b>No tickets waiting</b><span>Add GDS files above and they will be listed here.</span></div>}>
      {d => <><Stats items={[['Waiting', int(d.summary.pending)], ['Confirmed', int(d.summary.converted)]]} />{can('gds.manage') && ['PENDING', 'IGNORED'].includes(q.status) && d.rows.length > 1 && <div><button className="btn slim" onClick={() => setSel(d.rows)}>Select all {d.rows.length} on this page</button></div>}</>}</List>
    {form && <SaleForm category={KIND[form.doc_type] ?? 'TICKET'} preset={{ ...fromGds(form), ...(form.doc_type === 'REFUND' && (!form.currency || form.currency === 'SAR') ? { agent_refund: form.total } : {}), sale_date: form.issue_date && form.issue_date <= today ? form.issue_date : today }} onClose={() => setForm(null)} onSaved={reload} />}
    {group && <BulkForm tickets={[...group].sort((a, b) => a.id - b.id)} onClose={() => setGroup(null)} onSaved={reload} />}
  </>
}
