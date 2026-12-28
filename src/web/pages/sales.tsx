import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { addDays, api, day, int, money, r2, saveText, when } from '../api.ts'
import { Amt, ClientPick, Combo, Confirm, DateRange, Dialog, DropFile, Err, Fields, FormDialog, Head, Icon, label, List, opt, Pick, Pop, Search, Stats, Tag, toast, useApp, type Col, type Field, type Opt } from '../ui.tsx'

export const CATS: [string, string][] = [['TICKET', 'Air ticket'], ['REISSUE', 'Reissue'], ['REFUND', 'Refund'], ['VOID', 'Void sale'], ['BAGGAGE', 'Extra baggage'], ['EMD', 'EMD'], ['SERVICE', 'Service sale']]
const cat = (c: string) => CATS.find(x => x[0] === c)![1]
const n = (v: any) => Number(v) || 0
const sellers = (look: any) => opt(look.vendors.filter((v: any) => v.kind !== 'STAFF'))

function useRoutes(): Opt[] {
  return useMemo(() => ['MED-DAC', 'DAC-MED', 'MED-DAC-MED', 'JED-DAC', 'DAC-JED', 'JED-DAC-JED', 'RUH-DAC', 'DAC-RUH', 'RUH-DAC-RUH', 'DMM-DAC', 'DAC-DMM', 'DAC-DXB', 'DAC-DOH', 'DAC-KUL', 'MED-CGP', 'JED-CGP', 'MED-ZYL', 'JED-ZYL'].map(r => ({ value: r, label: r })), [])
}
/** Cash drawers of the entry's own branch, and every bank account with that branch's first. */
export function useAccounts() {
  const { look, me } = useApp()
  const cash = (br: any) => look.accounts.filter(a => a.kind === 'CASH' && a.branch_id === Number(br || me.branch_id))
  const bank = (br: any) => look.accounts.filter(a => a.kind !== 'CASH').sort((a, b) => Number(b.branch_id === Number(br)) - Number(a.branch_id === Number(br)))
  return { cash, bank, first: (br: any) => ({ cash_account_id: cash(br)[0]?.id ?? '', bank_account_id: bank(br)[0]?.id ?? '' }) }
}
export function useMoneyFields(out?: boolean) {
  const acc = useAccounts()
  const fields: Field[] = [
    { name: 'cash', label: out ? 'Cash paid out' : 'Cash received', type: 'money', span: 3 }, { name: 'cash_account_id', label: 'Cash drawer', type: 'pick', opts: v => opt(acc.cash(v.branch_id)), span: 3, when: v => n(v.cash) > 0, req: true },
    { name: 'bank', label: out ? 'Bank / online paid out' : 'Bank / online received', type: 'money', span: 3, hint: v => (v.foreign ? 'Calculated from the foreign amount' : '') }, { name: 'bank_account_id', label: 'Bank account', type: 'pick', opts: v => opt(acc.bank(v.branch_id)), span: 3, when: v => n(v.bank) > 0, req: true, hint: acc.bank('').length ? '' : 'Add a bank account under Administration first' },
    { name: 'trx_no', label: 'Bank transaction / reference no', span: 3, when: v => n(v.bank) > 0 },
  ]
  return { fields, first: acc.first, patch: (p: any) => ('branch_id' in p ? acc.first(p.branch_id) : {}) }
}
/** Money sent in another currency: type either side, the other follows. */
export const foreignFields = (look: any, target: string): Field[] => [
  { name: 'foreign', label: 'Paid in another currency (bKash, USD, EUR)', type: 'check', span: 12 },
  { name: 'currency', label: 'Currency', type: 'select', span: 3, when: v => v.foreign, req: true, opts: look.currencies.filter((c: any) => c.code !== 'SAR').map((c: any) => ({ value: c.code, label: `${c.code}, ${c.name}` })) },
  { name: 'fx_amount', label: 'Amount in that currency', type: 'money', span: 3, when: v => v.foreign, req: true },
  { name: 'fx_rate', label: 'SAR for 1 unit', type: 'number', span: 3, when: v => v.foreign, req: true, hint: v => (n(v.fx_rate) && n(v.fx_rate) < 1 ? `1 SAR = ${(1 / n(v.fx_rate)).toFixed(2)} ${v.currency}` : '') },
  { name: 'fx_note', type: 'custom', span: 3, when: v => v.foreign, render: v => <div className="f"><span className="lab">Received in SAR</span><b className="num" style={{ fontSize: 20 }}>{money(n(v[target]))}</b></div> },
]
export const foreignPatch = (look: any, target: string) => (p: any, v: any) => {
  const o: any = {}
  if ('foreign' in p) { if (!p.foreign) return { currency: '', fx_amount: '', fx_rate: '' }; o.currency = v.currency || 'BDT'; o.fx_rate = look.currencies.find((c: any) => c.code === o.currency)?.rate ?? '' }
  if ('currency' in p) o.fx_rate = look.currencies.find((c: any) => c.code === p.currency)?.rate ?? ''
  const m = { ...v, ...o }
  if (m.foreign) { if (target in p && !('fx_amount' in p) && n(m.fx_rate)) o.fx_amount = r2(n(p[target]) / n(m.fx_rate)); else if ('fx_amount' in p || 'fx_rate' in p || 'currency' in p) o[target] = n(m.fx_amount) && n(m.fx_rate) ? r2(n(m.fx_amount) * n(m.fx_rate)) : m[target] }
  return o
}
export const branchField = (look: any, me: any): Field[] => (me.all_branches && look.branches.length > 1 ? [{ name: 'branch_id', label: 'Branch', type: 'select', opts: opt(look.branches), span: 3, req: true }] : [])

export function SaleForm({ category, sale, preset, onClose, onSaved }: { category: string; sale?: any; preset?: any; onClose: () => void; onSaved: (r: any) => void }) {
  const { look, me, today, branch } = useApp(), refund = category === 'REFUND', service = category === 'SERVICE', edit = !!sale
  const mf = useMoneyFields(refund), routes = useRoutes()
  const [picked, setPicked] = useState<Opt | undefined>(sale ? { value: sale.client_id, label: sale.client_name } : preset?.client_name ? { value: preset.client_id, label: preset.client_name } : undefined)
  const vendors = sellers(look), airlines = look.airlines.map(a => ({ value: a.id, label: `${a.code}, ${a.name}` }))
  const fields: Field[] = [
    ...(edit ? [] : branchField(look, me)),
    { name: 'sale_date', label: refund ? 'Refund date' : category === 'REISSUE' ? 'Reissue date' : 'Sales date', type: 'date', req: true, span: 3 },
    ...(service ? [{ name: 'service_id', label: 'Service', type: 'pick', opts: opt(look.services), req: true, span: 3 }, { name: 'baggage_qty', label: 'Quantity', type: 'number', span: 3, hint: v => { const x = look.services.find(y => y.id === v.service_id); return x?.default_sell ? `Usual price ${money(x.default_sell)} each` : '' } }] as Field[] : []),
    { name: 'vendor_id', label: service ? 'Supplier (if it has a cost)' : 'Agent / vendor', type: 'pick', opts: vendors, req: !service, span: 3, hint: vendors.length ? '' : 'Add vendors under Administration first' },
    ...(service ? [] : [{ name: 'airline_id', label: 'Airline', type: 'pick', opts: airlines, req: true, span: 3 }, { name: 'pnr', label: 'PNR', req: category !== 'VOID', span: 3, ph: 'ABC123' }, { name: 'ticket_no', label: category === 'EMD' ? 'EMD number' : 'Ticket / EMD number', req: true, span: 3, ph: '997-1234567890' },
      ...(refund ? [] : [{ name: 'flight_date', label: 'Flight date', type: 'date', span: 3 }, ...(category === 'TICKET' ? [{ name: 'return_date', label: 'Return date', type: 'date', span: 3 }] : [])]), { name: 'route', label: 'Route', type: 'custom', span: 3, render: (v: any, set: any) => <RouteField v={v} set={set} opts={routes} /> }] as Field[]),
    { name: 's1', type: 'section', label: 'Customer' },
    { name: 'customer_type', label: 'Customer type', type: 'select', span: 3, opts: [{ value: 'WALK_IN', label: 'Walk-in (counter)' }, { value: 'REGULAR', label: 'Regular client (credit)' }] },
    { name: 'client_id', label: 'Client', type: 'custom', span: 3, when: v => v.customer_type === 'REGULAR', render: (v, set) => <ClientField v={v} set={set} picked={picked} setPicked={setPicked} /> },
    { name: 'passenger_name', label: service ? 'Customer name' : 'Passenger name', req: true, span: 3 }, { name: 'mobile', label: 'Mobile number', req: true, span: 3 },
    ...(category === 'TICKET' ? [{ name: 'pax_type', label: 'Passenger type', type: 'select', span: 3, opts: ['Adult', 'Child', 'Infant'].map(x => ({ value: x, label: x })) }, { name: 'passport_no', label: 'Passport number', span: 3 }] as Field[] : []),
    ...(category === 'BAGGAGE' ? [{ name: 's2', type: 'section', label: 'Baggage' }, { name: 'baggage_qty', label: 'Pieces', type: 'number', span: 3 }, { name: 'baggage_weight', label: 'Weight', span: 3, ph: '23 kg' }, { name: 'gds_pnr', label: 'GDS PNR', span: 3 }, { name: 'airline_pnr', label: 'Airline PNR', span: 3 },
      { name: 'baggage_status', label: 'Status', type: 'select', span: 3, opts: ['IN_PROCESS', 'COMPLETED', 'MAILED', 'REFUND'].map(x => ({ value: x, label: label(x) })) }, { name: 'baggage_handler', label: 'Handled by', span: 3 }, { name: 'central_pay_date', label: 'Central payment date', type: 'date', span: 3 }, { name: 'baggage_remarks', label: 'Baggage note', span: 3 }] as Field[] : []),
    { name: 's3', type: 'section', label: refund ? 'Refund' : 'Price and payment' },
    ...(refund ? [{ name: 'agent_refund', label: 'Refund from airline / agent', type: 'money', req: true }, { name: 'client_refund', label: 'Refund to passenger', type: 'money', req: true }] as Field[]
      : [{ name: 'sell', label: 'Selling price', type: 'money', req: true }, { name: 'cost', label: service ? 'Cost' : 'Airline cost', type: 'money', req: !service }, ...(['TICKET', 'REISSUE'].includes(category) ? [{ name: 'base_fare', label: 'Base fare', type: 'money', hint: 'Optional. PLV is counted on it.' }] : [])] as Field[]),
    ...(edit ? [] : [...mf.fields, ...(refund ? [] : foreignFields(look, 'bank'))]),
    ...(category === 'VOID' && !edit ? [{ name: 'void_original', label: 'Void the original ticket with this number', type: 'check', span: 12, hint: 'Its sale is undone. Money already received moves to this charge, and the rest stays as the customer\'s credit.' } as Field] : []),
    { name: 'files', label: 'Attachments', type: 'files', span: 6 }, { name: 'remarks', label: 'Remarks', type: 'area', span: 6 },
  ]
  const initial = { sale_date: today, customer_type: 'WALK_IN', pax_type: 'Adult', baggage_qty: 1, baggage_status: 'IN_PROCESS', branch_id: branch || me.branch_id, files: [], void_original: category === 'VOID', ...mf.first(branch || me.branch_id), ...preset, ...(sale ? Object.fromEntries(Object.entries(sale).filter(([, v]) => v !== null)) : {}), ...(edit ? { files: [] } : {}) }
  // the usual price and cost of a service, times the quantity
  const usual = (p: any, v: any) => { const x = ('service_id' in p || 'baggage_qty' in p) && look.services.find(y => y.id === v.service_id); return x && (x.default_sell || x.default_cost) ? { ...(preset?.sell || edit ? {} : { sell: r2(x.default_sell * (n(v.baggage_qty) || 1)) }), cost: x.default_cost ? r2(x.default_cost * (n(v.baggage_qty) || 1)) : '' } : {} }
  // the ticket number already tells most of what a refund, reissue or void needs
  const lookup = async (v: any, set: (p: any) => void) => {
    const r = await api.get(`/sales-lookup?key=${encodeURIComponent(v.ticket_no || v.pnr || '')}`)
    const s = r.sales[0], g = r.gds[0]
    if (s) { setPicked({ value: s.client_id, label: s.client_name }); set({ vendor_id: s.vendor_id ?? '', airline_id: s.airline_id ?? '', pnr: s.pnr, ticket_no: v.ticket_no || s.ticket_no, flight_date: s.flight_date ?? '', route: s.route, customer_type: s.customer_type, client_id: s.client_id, passenger_name: s.passenger_name, mobile: s.mobile }); toast(`Filled from invoice ${s.invoice_no}`) }
    else if (g) { set(fromGds(g)); toast('Filled from the GDS queue') } else toast('Nothing is known about this number yet')
  }
  return <FormDialog title={edit ? `Edit ${cat(category).toLowerCase()} ${sale.invoice_no}` : service ? 'New service sale' : `New ${cat(category).toLowerCase()}`} fields={fields} initial={initial} action={edit ? 'Save changes' : `Save ${cat(category).toLowerCase()}`} onClose={onClose} onSaved={onSaved}
    patch={(p, v) => ({ ...mf.patch(p), ...foreignPatch(look, 'bank')(p, v), ...(service ? usual(p, v) : {}) })} save={v => { const b = { ...v, category, files: v.files.map((f: any) => f.id), baggage_qty: category === 'BAGGAGE' || service ? n(v.baggage_qty) : 0, baggage_status: category === 'BAGGAGE' ? v.baggage_status : '', fx_rate: n(v.fx_rate), fx_amount: n(v.fx_amount), currency: v.foreign ? v.currency : '' }; return edit ? api.put(`/sales/${sale.id}`, b) : api.post('/sales', b) }} done={r => (edit ? 'Changes saved' : `Saved as ${r.invoice_no}`)}
    below={(v, set) => { const sell = n(v.sell), got = n(v.cash) + n(v.bank), back = n(v.client_refund)
      return <>{!edit && !service && ['REFUND', 'REISSUE', 'VOID', 'BAGGAGE', 'TICKET'].includes(category) && (v.ticket_no || v.pnr) && !v.passenger_name && <div className="alert ok row"><span className="grow">Already entered this ticket or PNR before?</span><button type="button" className="btn slim" onClick={() => lookup(v, set)}>Fill from it</button></div>}
        <div className="sums">{refund ? <><div><span>From airline</span><b>{money(n(v.agent_refund))}</b></div><div><span>Our profit</span><b className={n(v.agent_refund) - back < 0 ? 'neg' : 'pos'}>{money(n(v.agent_refund) - back)}</b></div>{!edit && <><div><span>Paid to passenger</span><b>{money(got)}</b></div><div><span>Still to pay</span><b className={back - got > 0 ? 'owe' : ''}>{money(back - got)}</b></div></>}</>
          : <><div><span>Profit</span><b className={sell - n(v.cost) < 0 ? 'neg' : 'pos'}>{money(sell - n(v.cost))}</b></div>{!edit && <><div><span>Received</span><b>{money(got)}</b></div><div><span>Balance due</span><b className={sell - got > 0 ? 'owe' : ''}>{money(sell - got)}</b></div></>}</>}</div></> }} />
}
const RouteField = ({ v, set, opts }: any) => <div className="f"><label htmlFor="sale-route">Route</label><Combo id="sale-route" value={v.route ?? ''} free options={opts} placeholder="MED-DAC" onChange={x => set({ route: x })} /></div>
const ClientField = ({ v, set, picked, setPicked }: any) => <div className="f"><label htmlFor="sale-client">Client<span className="req"> *</span></label><ClientPick id="sale-client" key={picked?.value ?? 'x'} regular value={v.client_id ?? ''} picked={picked} branch={v.branch_id} onChange={async (id, o) => { set({ client_id: id }); setPicked(o); if (id && !v.mobile) { const r = await api.get(`/clients-search?id=${id}`); if (r.rows[0]) set({ mobile: r.rows[0].mobile }) } }} /></div>
export const fromGds = (g: any) => ({ gds_item_id: g.id, pnr: g.pnr, ticket_no: g.ticket_no, passenger_name: g.passenger, airline_id: g.airline_id ?? '', route: g.route, sale_date: undefined, flight_date: g.flight_date ?? '', return_date: g.return_date ?? '', ...(g.currency && g.currency !== 'SAR' ? { remarks: `GDS fare ${g.currency} ${money(g.total)}` } : { cost: g.total, base_fare: g.base_fare || '' }) })

export function BulkForm({ onClose, onSaved, tickets }: { onClose: () => void; onSaved: () => void; tickets?: any[] }) {
  const { look, me, today, branch } = useApp(), mf = useMoneyFields(), routes = useRoutes()
  const blank = () => ({ k: Math.random(), passenger_name: '', ticket_no: '', pax_type: 'Adult', sell: '', cost: '' })
  const fromQueue = (g: any) => ({ ...blank(), passenger_name: g.passenger, ticket_no: g.ticket_no, cost: g.currency && g.currency !== 'SAR' ? '' : g.total, base_fare: g.currency && g.currency !== 'SAR' ? 0 : g.base_fare, gds_item_id: g.id }), trip = (g: any) => ({ airline_id: g.airline_id ?? '', route: g.route, flight_date: g.flight_date ?? '', return_date: g.return_date ?? '' })
  const [v, setV] = useState<any>({ sale_date: today, customer_type: 'WALK_IN', branch_id: branch || me.branch_id, files: [], ...mf.first(branch || me.branch_id), ...(tickets ? { ...trip(tickets[0]), pnr: tickets[0].pnr, client_name: tickets[0].passenger } : {}) }), [pax, setPax] = useState<any[]>(tickets?.map(fromQueue) ?? [blank(), blank()]), [e, setE] = useState(''), [busy, setBusy] = useState(false), [picked, setPicked] = useState<Opt>(), [dirty, setDirty] = useState(false)
  const patch = foreignPatch(look, 'bank'), set = (p: any) => { setDirty(true); setV((o: any) => ({ ...o, ...p, ...mf.patch(p), ...patch(p, { ...o, ...p }) })) }, setP = (i: number, p: any) => { setDirty(true); setPax(l => l.map((x, j) => (j === i ? { ...x, ...p } : x))) }
  const sell = pax.reduce((s, p) => s + n(p.sell), 0), cost = pax.reduce((s, p) => s + n(p.cost), 0), got = n(v.cash) + n(v.bank)
  const fetchPnr = async () => {
    const r = await api.get(`/sales-lookup?key=${encodeURIComponent(v.pnr ?? '')}`)
    if (!r.gds.length) return toast('No waiting GDS ticket has this PNR')
    set(trip(r.gds[0]))
    setPax(r.gds.map(fromQueue))
  }
  return <Dialog size="huge" title="Group booking, several passengers" dirty={dirty} onClose={onClose} footer={<>{e && <span className="grow"><Err e={e} /></span>}<button className="btn" onClick={onClose}>Cancel</button><button className="btn main" disabled={busy} form="bulk">{busy ? 'Saving' : `Save ${pax.length} ticket${pax.length > 1 ? 's' : ''}`}</button></>}>
    <form id="bulk" className="stack" onSubmit={async ev => { ev.preventDefault(); setBusy(true); setE(''); try { const r = await api.post('/sales/bulk', { ...v, files: v.files.map((f: any) => f.id), fx_rate: n(v.fx_rate), fx_amount: n(v.fx_amount), currency: v.foreign ? v.currency : '', passengers: pax.map(({ k, ...p }) => p) }); toast(`${r.sales.length} tickets saved in group ${r.group_no}`); onSaved(); onClose() } catch (x: any) { setE(x.message); setBusy(false) } }}>
      <Fields v={v} set={set} fields={[...branchField(look, me), { name: 'sale_date', label: 'Sales date', type: 'date', req: true, span: 3 }, { name: 'vendor_id', label: 'Agent / vendor', type: 'pick', opts: sellers(look), req: true, span: 3 }, { name: 'pnr', label: 'PNR', req: true, span: 3, hint: v.pnr?.length > 4 ? <button type="button" className="btn slim" onClick={fetchPnr}>Fetch from GDS queue</button> : '' }, { name: 'airline_id', label: 'Airline', type: 'pick', opts: look.airlines.map(a => ({ value: a.id, label: `${a.code}, ${a.name}` })), req: true, span: 3 }, { name: 'flight_date', label: 'Flight date', type: 'date', span: 3 }, { name: 'return_date', label: 'Return date', type: 'date', span: 3 }, { name: 'route', type: 'custom', span: 3, render: (x, s) => <RouteField v={x} set={s} opts={routes} /> },
        { name: 'customer_type', label: 'Customer type', type: 'select', span: 3, opts: [{ value: 'WALK_IN', label: 'Walk-in (counter)' }, { value: 'REGULAR', label: 'Regular client (credit)' }] }, { name: 'client_id', type: 'custom', span: 3, when: x => x.customer_type === 'REGULAR', render: (x, s) => <ClientField v={x} set={s} picked={picked} setPicked={setPicked} /> }, { name: 'client_name', label: 'Customer name', span: 3, when: x => x.customer_type === 'WALK_IN', req: true }, { name: 'mobile', label: 'Mobile number', req: true, span: 3 }]} />
      <div className="tbl"><table><thead><tr><th>Passenger name</th><th>Ticket / EMD number</th><th>Type</th><th className="n">Selling price</th><th className="n">Airline cost</th><th className="n">Profit</th><th><span className="vh">Remove</span></th></tr></thead><tbody>{pax.map((p, i) => <tr key={p.k}><td><input className="input" aria-label={`Passenger ${i + 1} name`} required value={p.passenger_name} onChange={x => setP(i, { passenger_name: x.target.value })} /></td><td><input className="input" aria-label={`Passenger ${i + 1} ticket`} required value={p.ticket_no} onChange={x => setP(i, { ticket_no: x.target.value })} /></td><td><select className="input" aria-label={`Passenger ${i + 1} type`} value={p.pax_type} onChange={x => setP(i, { pax_type: x.target.value })}>{['Adult', 'Child', 'Infant'].map(t => <option key={t}>{t}</option>)}</select></td>
        {['sell', 'cost'].map(k => <td key={k} className="n"><input className="input num right" style={{ width: 120 }} type="number" step="any" min="0" required aria-label={`Passenger ${i + 1} ${k === 'sell' ? 'selling price' : 'cost'}`} value={p[k]} onChange={x => setP(i, { [k]: x.target.value })} /></td>)}<td className="n" style={{ verticalAlign: 'middle' }}><Amt n={n(p.sell) - n(p.cost)} /></td><td>{pax.length > 1 && <button type="button" className="btn bare slim" aria-label={`Remove passenger ${i + 1}`} onClick={() => setPax(l => l.filter((_, j) => j !== i))}><Icon n="x" /></button>}</td></tr>)}</tbody></table></div>
      <div><button type="button" className="btn slim" onClick={() => setPax(l => [...l, { ...blank(), sell: l.at(-1)?.sell ?? '', cost: l.at(-1)?.cost ?? '' }])}><Icon n="plus" size={16} />Add passenger</button></div>
      <Fields v={v} set={set} fields={[{ name: 's', type: 'section', label: 'Payment' }, ...mf.fields, ...foreignFields(look, 'bank'), { name: 'files', label: 'Attachments', type: 'files', span: 6 }, { name: 'remarks', label: 'Booking note', type: 'area', span: 6 }]} />
      <div className="row"><button type="button" className="btn slim" onClick={() => set({ cash: sell, bank: '' })}>Fully paid in cash</button><button type="button" className="btn slim" onClick={() => set({ bank: sell, cash: '' })}>Fully paid by bank</button></div>
      <div className="sums"><div><span>Total selling</span><b>{money(sell)}</b></div><div><span>Total cost</span><b>{money(cost)}</b></div><div><span>Profit</span><b className={sell < cost ? 'neg' : 'pos'}>{money(sell - cost)}</b></div><div><span>Received</span><b>{money(got)}</b></div><div><span>Balance due</span><b className={sell > got ? 'owe' : ''}>{money(sell - got)}</b></div></div>
    </form></Dialog>
}

function ImportForm({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const { look, today, me, branch } = useApp()
  const [v, setV] = useState<any>({ sale_date: today, branch_id: branch || me.branch_id }), [rows, setRows] = useState<any[]>(), [e, setE] = useState(''), [busy, setBusy] = useState(false)
  const good = rows?.filter(r => !r.problem) ?? [], needVendor = good.some(r => !r.vendor_id) && !v.vendor_id
  const template = () => { saveText('ticket-import-template.csv', 'Sales Date,Ticket No,PNR,Passenger Name,Airline,Vendor,Route,Flight Date,Selling Price,Cost\r\n2026-01-15,997-1234567890,ABC123,RAHMAN/ABDUR MR,BG,,MED-DAC,2026-02-01,1500,1400\r\n') }
  return <Dialog size="huge" title="Import unpaid tickets from Excel" onClose={onClose} footer={<>{e && <span className="grow"><Err e={e} /></span>}<button className="btn" onClick={onClose}>Cancel</button><button className="btn main" disabled={busy || !good.length || !v.client_id || needVendor} onClick={async () => { setBusy(true); setE(''); try { const r = await api.post('/sales-import', { ...v, rows: good }); toast(`${r.count} tickets imported as unpaid sales`); onSaved(); onClose() } catch (x: any) { setE(x.message); setBusy(false) } }}>Import {good.length || ''} tickets</button></>}>
    <Fields v={v} set={p => setV({ ...v, ...p })} fields={[...branchField(look, me), { name: 'client_id', label: 'Client who owes for these tickets', type: 'client', regular: true, req: true }, { name: 'vendor_id', label: 'Vendor, when the file has none', type: 'pick', opts: sellers(look) }, { name: 'sale_date', label: 'Sales date, when the file has none', type: 'date', req: true }]} />
    <DropFile accept=".xlsx,.xls,.csv" busy={busy} text="Excel or CSV. The first rows are checked before anything is saved." onFile={async ([f]) => { setBusy(true); setE(''); try { setRows((await api.upload('/sales-import/preview', f)).rows) } catch (x: any) { setE(x.message) } setBusy(false) }} />
    <div><button className="btn slim" onClick={template}>Download the template</button></div>
    {rows && <><p>{good.length} of {rows.length} rows are ready.{rows.length > good.length && ' Rows with a problem are left out.'}{needVendor && ' Choose a vendor above for the rows that have none.'}</p><div className="tbl panel" style={{ maxHeight: 340 }}><table><thead><tr><th>Date</th><th>Ticket</th><th>PNR</th><th>Passenger</th><th>Airline</th><th>Vendor</th><th>Route</th><th className="n">Selling</th><th className="n">Cost</th><th>Check</th></tr></thead><tbody>{rows.slice(0, 200).map((r, i) => <tr key={i}><td className="nw">{day(r.sale_date)}</td><td>{r.ticket_no}</td><td>{r.pnr}</td><td>{r.passenger_name}</td><td>{r.airline}</td><td>{r.vendor}</td><td>{r.route}</td><td className="n">{money(r.sell)}</td><td className="n">{money(r.cost)}</td><td>{r.problem ? <span className="neg">{r.problem}</span> : 'Ready'}</td></tr>)}</tbody></table></div></>}
  </Dialog>
}

export const saleCols: Col[] = [
  { key: 'sale_date', title: 'Date', render: s => day(s.sale_date), nw: true }, { key: 'invoice_no', title: 'Invoice', nw: true, render: s => <Link to={`/sales/${s.id}`}>{s.invoice_no}</Link> }, { key: 'category', title: 'Type', render: s => (s.category === 'SERVICE' ? s.service_name : label(s.category)), val: s => (s.category === 'SERVICE' ? s.service_name : label(s.category)) },
  { key: 'passenger_name', title: 'Passenger', render: s => <>{s.passenger_name}<span className="sub">{s.mobile}</span></> }, { key: 'mobile', title: 'Mobile', off: true }, { key: 'client_name', title: 'Client', off: true }, { key: 'customer_type', title: 'Customer type', render: s => label(s.customer_type), val: s => label(s.customer_type), off: true },
  { key: 'ticket_no', title: 'Ticket no', nw: true }, { key: 'pnr', title: 'PNR' }, { key: 'route', title: 'Route', nw: true }, { key: 'airline_code', title: 'Airline' }, { key: 'vendor_name', title: 'Agent' }, { key: 'flight_date', title: 'Flight date', render: s => day(s.flight_date), off: true, nw: true },
  { key: 'sell', title: 'Sales', num: true, total: true }, { key: 'cost', title: 'Net fare', num: true, total: true }, { key: 'profit', title: 'Profit', num: true, total: true }, { key: 'cash_received', title: 'Cash', num: true, total: true }, { key: 'bank_received', title: 'Bank / online', num: true, total: true }, { key: 'due', title: 'Due', num: true, total: true, render: s => (s.due > 0 ? <Amt n={s.due} c="owe" /> : '') },
  { key: 'agent_refund', title: 'Airline refund', num: true, off: true, total: true }, { key: 'client_refund', title: 'Client refund', num: true, off: true, total: true }, { key: 'refund_cash', title: 'Refund paid, cash', num: true, off: true, total: true }, { key: 'refund_bank', title: 'Refund paid, bank', num: true, off: true, total: true },
  { key: 'pay_status', title: 'Status', render: s => <Tag s={s.pay_status} />, val: s => label(s.pay_status) }, { key: 'baggage_status', title: 'Baggage', render: s => <Tag s={s.baggage_status} />, off: true, val: s => label(s.baggage_status) }, { key: 'baggage_weight', title: 'Baggage weight', off: true }, { key: 'baggage_handler', title: 'Baggage handler', off: true },
  { key: 'sales_by_name', title: 'Sold by', off: true }, { key: 'branch_name', title: 'Branch', off: true }, { key: 'remarks', title: 'Remarks', off: true }, { key: 'op_status', title: 'Ticket status', off: true, render: s => label(s.op_status), val: s => label(s.op_status) }, { key: 'baggage_qty', title: 'Pieces', int: true, off: true }, { key: 'group_no', title: 'Group', off: true }, { key: 'created_at', title: 'Entered', off: true, nw: true, render: s => when(s.created_at), val: s => when(s.created_at) }, { key: 'attachments', title: 'Files', int: true, off: true },
]

export function Sales() {
  const { today, look, can } = useApp(), [sp, setSp] = useSearchParams(), nav = useNavigate()
  const routes = useRoutes()
  const [q, setQ] = useState<any>({ from: sp.get('category') ? '' : today, to: sp.get('category') ? '' : today, category: sp.get('category') ?? '' }), [form, setForm] = useState<any>(null), [k, bump] = useState(0), [del, setDel] = useState<any>(null), [bag, setBag] = useState<any>(null)
  useEffect(() => { const c = sp.get('new'); if (c) { setForm({ category: c }); setSp({}, { replace: true }) } }, [sp])
  const up = (p: any) => setQ((o: any) => ({ ...o, ...p })), saved = () => bump(x => x + 1)
  const edit = async (s: any) => { const r = await api.get(`/sales/${s.id}`); setForm({ category: s.category, sale: r.sale }) }
  return <>
    <Head title="Quick sales" note="Tickets, reissues, refunds, voids, baggage and services">{can('sales.create') && <><button className="btn main" onClick={() => setForm({ category: 'TICKET' })}><Icon n="plus" />New ticket</button>
      <Pop button={p => <button className="btn" {...p}>Other entries</button>}>{CATS.slice(1).map(([c, t]) => <button key={c} onClick={() => setForm({ category: c })}>{t}</button>)}</Pop><Pop button={p => <button className="btn" {...p}>Group and import</button>}><button onClick={() => setForm({ bulk: true })}>Group booking, several passengers</button><button onClick={() => setForm({ imp: true })}>Import unpaid tickets from Excel</button></Pop></>}</Head>
    <div className="filters"><Search value={q.search ?? ''} onChange={search => up({ search })} ph="Ticket, PNR, passenger, invoice" /><DateRange from={q.from} to={q.to} onChange={up} /><div className="seg">{([['Today', today], ['7 days', addDays(today, -6)], ['Month', `${today.slice(0, 8)}01`]] as const).map(([t, f]) => <button key={t} className={q.from === f && q.to === today ? 'on' : ''} onClick={() => up({ from: f, to: today })}>{t}</button>)}</div>
      <Pick value={q.category} onChange={category => up({ category })} opts={CATS.map(([value, l]) => ({ value, label: l }))} ph="All types" /><Pick value={q.status ?? ''} onChange={status => up({ status })} opts={['PAID', 'PARTIAL', 'DUE', 'REFUNDED', 'REFUND DUE', 'VOIDED'].map(value => ({ value, label: label(value) }))} ph="Any status" /><Pick value={q.vendor ?? ''} onChange={vendor => up({ vendor })} opts={opt(look.vendors)} ph="All agents" /><Pick value={q.airline ?? ''} onChange={airline => up({ airline })} opts={opt(look.airlines, a => a.code)} ph="All airlines" /><Pick value={q.staff ?? ''} onChange={staff => up({ staff })} opts={opt(look.staff)} ph="All staff" /><div className="field"><Combo free value={q.route ?? ''} onChange={route => up({ route })} options={routes} placeholder="Any route" /></div></div>
    <List url="/sales" params={q} reloadKey={k} name="sales" title={`Sales ${q.from} ${q.to}`.trim()} cols={saleCols} onRow={s => nav(`/sales/${s.id}`)} acts={s => <>{s.category === 'BAGGAGE' && can('sales.edit') && <button className="btn bare slim" onClick={() => setBag(s)}>Status</button>}{can('sales.edit') && s.op_status !== 'VOIDED' && <button className="btn bare slim" onClick={() => edit(s)}>Edit</button>}{can('sales.delete') && <button className="btn bare slim bad" onClick={() => setDel(s)}>Delete</button>}</>}
      empty={<div className="empty"><b>No sales match</b>{can('sales.create') && <button className="btn main" onClick={() => setForm({ category: 'TICKET' })}>Enter a ticket</button>}</div>}>
      {d => <Stats items={[['Sales', money(d.summary.sales)], ['Net fare', money(d.summary.net_fare)], ['Profit', <Amt n={d.summary.profit} />, d.summary.refund_profit ? `Includes ${money(d.summary.refund_profit)} from refunds` : undefined], ['Cash', money(d.summary.cash)], ['Bank / online', money(d.summary.bank)], ['Due', <Amt n={d.summary.due} c={d.summary.due > 0 ? 'owe' : ''} />], ['Tickets', int(d.summary.tickets), `${int(d.summary.reissues)} reissued, ${int(d.summary.voids)} void, ${int(d.summary.baggage)} baggage`], ['Refunds', int(d.summary.refunds), `Paid ${money(d.summary.refund_cash)} cash, ${money(d.summary.refund_bank)} bank`]]} />}</List>
    {form?.category && <SaleForm key={form.category + (form.sale?.id ?? '')} {...form} onClose={() => setForm(null)} onSaved={saved} />}{bag && <FormDialog size="narrow" title={`Baggage of ${bag.invoice_no}`} action="Save status" done="Status saved" initial={{ status: bag.baggage_status }} fields={[{ name: 'status', label: 'Status', type: 'select', req: true, span: 12, opts: ['IN_PROCESS', 'COMPLETED', 'MAILED', 'REFUND'].map(x => ({ value: x, label: label(x) })) }]} save={v => api.post(`/sales/${bag.id}/baggage-status`, v)} onClose={() => setBag(null)} onSaved={saved} />}{form?.bulk && <BulkForm onClose={() => setForm(null)} onSaved={saved} />}{form?.imp && <ImportForm onClose={() => setForm(null)} onSaved={saved} />}
    {del && <Confirm title={`Delete ${del.invoice_no}?`} text={<>The sale of <b>{del.passenger_name}</b> and the money received on it are taken out of the accounts. The audit history keeps a copy.</>} action="Delete sale" onClose={() => setDel(null)} onYes={async () => { await api.del(`/sales/${del.id}`); toast(`${del.invoice_no} deleted`); saved() }} />}
  </>
}
