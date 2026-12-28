import { useState } from 'react'
import { Link } from 'react-router-dom'
import { addDays, day, int, money, qs, r2, useApi } from '../api.ts'
import { Amt, Columns, DateRange, Empty, Err, HBars, Head, opt, Pick, Stats, Table, Tabs, useApp } from '../ui.tsx'

export function Dashboard() {
  const { today, branch, look, me, can } = useApp()
  const [r, setR] = useState({ from: addDays(today, -29), to: today }), [preset, setP] = useState('30 days'), [tab, setTab] = useState('sales'), [vendor, setV] = useState<any>(''), [noUmrah, setU] = useState(false)
  const d = useApi(`/dashboard${qs({ ...r, branch, vendor, no_umrah: noUmrah })}`), x = d.data
  const sets: Record<string, [string, string]> = { Today: [today, today], '7 days': [addDays(today, -6), today], 'This month': [`${today.slice(0, 8)}01`, today], '30 days': [addDays(today, -29), today], 'This year': [`${today.slice(0, 5)}01-01`, today], All: ['', ''] }
  const on = (k: string) => tab === k || tab === 'all'
  return <>
    <Head title={`Good day, ${me.name.split(' ')[0]}`} note={x && r.from ? `${day(r.from)} to ${day(r.to)}` : 'All time'}>{can('sales.create') && <Link className="btn main" to="/sales?new=TICKET">New ticket sale</Link>}</Head>
    <div className="filters"><div className="seg">{Object.keys(sets).map(k => <button key={k} className={preset === k ? 'on' : ''} aria-pressed={preset === k} onClick={() => { setP(k); setR({ from: sets[k][0], to: sets[k][1] }) }}>{k}</button>)}</div><DateRange {...r} onChange={v => { setR(v); setP('') }} /><Pick value={vendor} onChange={setV} opts={opt(look.vendors)} ph="All agents" /><label className="check"><input type="checkbox" checked={noUmrah} onChange={e => setU(e.target.checked)} />Leave out Umrah</label></div>
    <Tabs value={tab} onChange={setTab} tabs={[['sales', 'Sales'], ['money', 'Cash and bank'], ['ops', 'Ticketing'], ['all', 'Everything']]} />
    <Err e={d.error} />
    {x && <div className={`stack ${d.loading ? 'busy' : ''}`}>
      {on('sales') && <>
        <div className="stub"><div><div>Sales</div><div className="big">{money(x.sales.sales)} <small>SAR</small></div><dl><div><dt>Cost</dt><dd>{money(x.sales.cost)}</dd></div><div><dt>Tickets</dt><dd>{int(x.sales.tickets)}</dd></div><div><dt>All entries</dt><dd>{int(x.sales.entries)}</dd></div></dl></div><div><div>Profit</div><div className="big">{money(x.sales.profit)}</div><dl><div><dt>Margin</dt><dd>{x.sales.sales ? (x.sales.profit / x.sales.sales * 100).toFixed(2) : '0.00'}%</dd></div></dl></div></div>
        {x.daily.length > 1 && <section className="panel pad stack"><h2>Sales by day</h2><Columns data={x.daily} /></section>}
        {x.sales.entries === 0 && <div className="panel"><Empty title="No sales in this period">{can('sales.create') && <Link className="btn main" to="/sales?new=TICKET">Enter the first ticket</Link>}</Empty></div>}
        {x.sales.entries > 0 && <><div className="two">{x.byBranch.length > 1 && <section className="panel pad stack"><h2>Branches</h2><HBars rows={x.byBranch.map((b: any) => ({ name: b.name, n: b.sales }))} /></section>}<section className="panel pad stack"><h2>Agents the tickets were bought from</h2><HBars rows={x.byVendor.slice(0, 8).map((b: any) => ({ name: b.name, n: b.sales }))} /></section></div>
          <section className="stack"><h2>Airlines</h2><Table name="dash-air" title="Airline sales" rows={x.byAirline} cols={[{ key: 'name', title: 'Airline', render: a => <>{a.name} <span className="muted">{a.code}</span></> }, { key: 'tickets', title: 'Tickets', int: true, total: true }, { key: 'share', title: 'Share', num: true, val: a => r2(a.sales / (x.sales.sales || 1) * 100), render: a => `${(a.sales / (x.sales.sales || 1) * 100).toFixed(1)}%` }, { key: 'sales', title: 'Sales', num: true, total: true }, { key: 'profit', title: 'Profit', num: true, total: true }]} /></section>
          {x.byBranch.length > 1 && <section className="stack"><h2>Branch performance</h2><Table name="dash-br" title="Branch performance" rows={x.byBranch} cols={[{ key: 'name', title: 'Branch' }, { key: 'tickets', title: 'Tickets', int: true, total: true }, { key: 'sales', title: 'Sales', num: true, total: true }, { key: 'profit', title: 'Profit', num: true, total: true }, { key: 'margin', title: 'Margin', num: true, val: b => (b.sales ? r2(b.profit / b.sales * 100) : 0), render: b => `${b.sales ? (b.profit / b.sales * 100).toFixed(2) : '0.00'}%` }]} /></section>}</>}
      </>}
      {on('money') && <>
        <Stats items={[['Cash and bank together', <Amt n={r2(x.cash + x.bank)} />], ['Cash in hand', <Amt n={x.cash} />], ['Bank and POS', <Amt n={x.bank} />], ['Clients owe', <Amt n={x.dues.due} c="owe" />, `${int(x.dues.clients)} clients`], ['Waiting for verification', int(x.verify.n), `${money(x.verify.amount)} SAR`]]} />
        <div className="two"><section className="panel pad stack"><h2>Money in and out in this period</h2><Stats items={[['Received', <Amt n={x.flow.inflow} />], ['Paid out', <Amt n={x.flow.outflow} />, `Expenses ${money(x.flow.expenses)}`], ['Net', <Amt n={x.flow.net} />]]} /><div className="row">{can('verify.view') && <Link className="btn slim" to="/accounts/verification">Verify receipts</Link>}{can('cashbook.view') && <Link className="btn slim" to="/cashbook">Open cashbook</Link>}</div></section>
          <section className="panel pad stack"><h2>Largest unpaid balances</h2>{x.topDue.length ? <HBars rows={x.topDue.map((c: any) => ({ name: c.name, n: c.due }))} /> : <p className="muted">Nobody owes anything.</p>}{can('due.view') && <div><Link className="btn slim" to="/reports/due">Collect dues</Link></div>}</section></div>
        <Table name="dash-acc" title="Cash and bank balances" rows={x.accounts} cols={[{ key: 'name', title: 'Account', render: a => <>{a.name}{a.bank_name && <span className="sub">{a.bank_name}</span>}</> }, { key: 'branch_name', title: 'Branch' }, { key: 'kind', title: 'Type', val: a => ({ CASH: 'Cash', BANK: 'Bank', POS: 'POS terminal' } as any)[a.kind], render: a => ({ CASH: 'Cash', BANK: 'Bank', POS: 'POS terminal' } as any)[a.kind] }, { key: 'balance', title: 'Balance', num: true, total: true }]} />
      </>}
      {on('ops') && <>
        <Stats items={[['Issued', int(x.sales.issued)], ['Reissued', int(x.sales.reissued)], ['Refunded', int(x.sales.refunded), `${money(x.sales.refund_paid)} SAR to clients`], ['Voided', int(x.voided), x.sales.void_profit ? `${money(x.sales.void_profit)} SAR kept` : undefined], ['Issued in the last 24 hours', int(x.void_window), 'May still be voidable'], ['Baggage in process', int(x.sales.baggage_pending)]]} />
        <div className="three"><section className="panel pad stack"><h2>Top airlines</h2><HBars rows={x.byAirline.slice().sort((a: any, b: any) => b.tickets - a.tickets).slice(0, 5).map((a: any) => ({ name: a.name, n: a.tickets }))} sub={a => int(a.n)} /></section><section className="panel pad stack"><h2>Top routes</h2>{x.byRoute.length ? <HBars rows={x.byRoute.map((a: any) => ({ name: a.name, n: a.tickets }))} sub={a => int(a.n)} /> : <p className="muted">No routes entered yet.</p>}</section><section className="panel pad stack"><h2>Staff</h2><HBars rows={x.byStaff.map((a: any) => ({ name: a.name, n: a.tickets }))} sub={a => int(a.n)} /></section></div>
      </>}
    </div>}
  </>
}
