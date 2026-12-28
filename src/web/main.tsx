import '@fontsource/barlow/400.css'
import '@fontsource/barlow/500.css'
import '@fontsource/barlow/600.css'
import '@fontsource/barlow-semi-condensed/400.css'
import '@fontsource/barlow-semi-condensed/600.css'
import './style.css'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Link, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { api, day, useApi } from './api.ts'
import { AppCtx, Err, Head, Icon, label, Pop, Tag, Toasts, type Lookups } from './ui.tsx'
import { PasswordForm } from './password.tsx'
import * as A from './pages/accounts.tsx'
import * as Ad from './pages/admin.tsx'
import { Cashbook, ManualReport } from './pages/cashbook.tsx'
import { Client, Clients } from './pages/clients.tsx'
import { Dashboard } from './pages/dashboard.tsx'
import { Gds } from './pages/gds.tsx'
import { Invoice } from './pages/invoice.tsx'
import { Plv } from './pages/plv.tsx'
import { Recon } from './pages/recon.tsx'
import * as R from './pages/reports.tsx'
import { Sales } from './pages/sales.tsx'

type Item = [string, string, string, () => ReactNode]
const MENU: [string, Item[]][] = [
  ['', [['/', 'Dashboard', 'dashboard.view', () => <Dashboard />], ['/sales', 'Quick sales', 'sales.view', () => <Sales />], ['/gds', 'GDS hub', 'gds.view', () => <Gds />]]],
  ['Cashbook', [['/cashbook', 'Daily cashbook', 'cashbook.view', () => <Cashbook />], ['/cashbook/manual', 'Manual entries report', 'cashbook.view', () => <ManualReport />]]],
  ['Accounts', [['/clients', 'Clients', 'clients.view', () => <Clients />], ['/reports/due', 'Due collection', 'due.view', () => <R.Due />], ['/accounts/adjustments', 'Bill adjustment', 'adjust.view', () => <A.Adjustments />], ['/accounts/transfers', 'Balance transfer', 'transfer.view', () => <A.Transfers />],
    ['/accounts/verification', 'Verification', 'verify.view', () => <A.Verification />], ['/accounts/adm', 'ADM (debit memos)', 'memo.view', () => <A.Memos kind="ADM" key="adm" />], ['/accounts/acm', 'ACM (credit memos)', 'memo.view', () => <A.Memos kind="ACM" key="acm" />]]],
  ['Reconciliation', [['/recon/bank', 'Bank statement', 'recon.view', () => <Recon kind="BANK" key="b" />], ['/recon/agent', 'Agent portal', 'recon.view', () => <Recon kind="VENDOR" key="v" />], ['/recon/iata', 'IATA BSP bill', 'recon.view', () => <Recon kind="IATA" key="i" />]]],
  ['Reports', [['/reports/overall', 'Overall sales statement', 'reports.view', () => <R.Overall />], ['/reports/sales', 'Sales statement', 'reports.view', () => <R.SalesStatement />], ['/reports/ledger', 'Unified ledger', 'reports.view', () => <R.Ledger />], ['/reports/client', 'Client statement', 'reports.view', () => <R.ClientStatement />], ['/plv', 'PLV / incentive', 'plv.view', () => <Plv />]]],
  ['Administration', [['/admin/config', 'Configuration', 'config.manage', () => <Ad.Config />], ['/admin/users', 'Users', 'users.manage', () => <Ad.Users />], ['/admin/roles', 'Roles and permissions', 'users.manage', () => <Ad.Roles />], ['/admin/branches', 'Branches', 'users.manage', () => <Ad.Master k="branches" key="1" />],
    ['/admin/vendors', 'Agents and vendors', 'masters.manage', () => <Ad.Vendors />], ['/admin/accounts', 'Cash and bank accounts', 'masters.manage', () => <Ad.Accounts />], ['/admin/heads', 'Income and expense heads', 'masters.manage', () => <Ad.Heads />], ['/admin/airlines', 'Airlines', 'masters.manage', () => <Ad.Master k="airlines" key="2" />],
    ['/admin/services', 'Services', 'masters.manage', () => <Ad.Master k="services" key="3" />], ['/admin/client-categories', 'Client categories', 'masters.manage', () => <Ad.Master k="client-categories" key="4" />], ['/admin/currencies', 'Currencies', 'masters.manage', () => <Ad.Currencies />], ['/admin/audit', 'Audit history', 'audit.view', () => <Ad.Audit />]]],
]

function Gate({ children, form }: { children?: ReactNode; form: ReactNode }) {
  return <div className="gate"><div className="pass"><h1>Every ticket, every riyal, one ledger</h1><p>Sales, cashbook, dues and bank statements of all your branches, kept in one place and always balanced.</p><div className="legs" aria-hidden="true">MED<i />DAC</div>{children}</div>{form}</div>
}
function SignIn({ onIn }: { onIn: () => void }) {
  const b = useApi('/brand'), [v, set] = useState({ username: '', password: '', remember: true }), [e, setE] = useState(''), [busy, setBusy] = useState(false)
  return <Gate form={<form onSubmit={async ev => { ev.preventDefault(); setBusy(true); setE(''); try { await api.post('/login', v); onIn() } catch (x: any) { setE(x.message); setBusy(false) } }}>
    {b.data?.logo && <img src="/api/brand/logo" alt="" />}<h1>Sign in to {b.data?.name ?? 'your office'}</h1>
    <div className="f"><label htmlFor="u">User name or email</label><input id="u" className="input" required autoFocus autoComplete="username" value={v.username} onChange={x => set({ ...v, username: x.target.value })} /></div>
    <div className="f"><label htmlFor="p">Password</label><input id="p" className="input" required type="password" autoComplete="current-password" value={v.password} onChange={x => set({ ...v, password: x.target.value })} /></div>
    <label className="check"><input type="checkbox" checked={v.remember} onChange={x => set({ ...v, remember: x.target.checked })} />Keep me signed in for 14 days</label>
    <Err e={e} /><button className="btn main" disabled={busy}>Sign in</button><p className="small muted">Forgot your password? Ask your administrator to set a new one.</p></form>} />
}
function Setup({ onIn }: { onIn: () => void }) {
  const [v, set] = useState<any>({}), [e, setE] = useState(''), [busy, setBusy] = useState(false)
  const F = (k: string, l: string, type = 'text', hint?: string, auto = 'off') => <div className="f"><label htmlFor={k}>{l}</label><input id={k} className="input" required type={type} autoComplete={auto} value={v[k] ?? ''} onChange={x => set({ ...v, [k]: x.target.value })} />{hint && <div className="hint">{hint}</div>}</div>
  return <Gate form={<form onSubmit={async ev => { ev.preventDefault(); if (v.password !== v.again) return setE('The two passwords are not the same'); setBusy(true); setE(''); try { await api.post('/setup', v); onIn() } catch (x: any) { setE(x.message); setBusy(false) } }}>
    <h1>Set up your agency</h1><p className="muted">This is done once. The account made here is the Super Admin.</p>
    {F('code', 'Setup code', 'text', 'The one-time code you were given with this link')}{F('company', 'Agency name')}{F('branch', 'First branch', 'text', 'For example: Head office')}{F('name', 'Your name', 'text', undefined, 'name')}{F('username', 'User name', 'text', undefined, 'username')}{F('password', 'Password', 'password', 'At least 10 characters', 'new-password')}{F('again', 'Password again', 'password', undefined, 'new-password')}
    <Err e={e} /><button className="btn main" disabled={busy}>Create and sign in</button></form>} />
}
function GlobalSearch() {
  const [t, setT] = useState(''), [d, setD] = useState<any>(null), ref = useRef<HTMLInputElement>(null), nav = useNavigate(), box = useRef<HTMLDivElement>(null)
  useEffect(() => { const k = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); ref.current?.focus() } }; const off = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setD(null) }; addEventListener('keydown', k); addEventListener('mousedown', off); return () => { removeEventListener('keydown', k); removeEventListener('mousedown', off) } }, [])
  useEffect(() => { if (t.trim().length < 3) return setD(null); let on = true; const x = setTimeout(() => api.get(`/search?q=${encodeURIComponent(t)}`).then(r => on && setD(r), () => {}), 250); return () => { on = false; clearTimeout(x) } }, [t])
  const go = (to: string) => { setT(''); setD(null); nav(to) }
  return <div className="find" ref={box}><input ref={ref} type="search" aria-label="Search PNR, ticket, invoice, passenger or client" placeholder="PNR, ticket, passenger (Ctrl+K)" value={t} onChange={e => setT(e.target.value)} onKeyDown={e => e.key === 'Escape' && setD(null)} />
    {d && <div className="pop wide">{d.sales.map((s: any) => <button key={s.id} onClick={() => go(`/sales/${s.id}`)}><span><b>{s.passenger_name}</b><br /><span className="small muted">{label(s.category)}, {s.ticket_no || s.invoice_no}{s.pnr && `, PNR ${s.pnr}`}, {day(s.sale_date)}</span></span><Tag s={s.pay_status} /></button>)}
      {d.clients.map((c: any) => <button key={`c${c.id}`} onClick={() => go(`/clients/${c.id}`)}><span><b>{c.name}</b><br /><span className="small muted">Client {c.code}, {c.mobile}</span></span></button>)}{!d.sales.length && !d.clients.length && <div className="muted" style={{ padding: 10 }}>Nothing found for "{t}"</div>}</div>}</div>
}

function Shell({ s, reload }: { s: any; reload: () => void }) {
  const look = useApi<Lookups>('/lookups'), notes = useApi('/notifications'), loc = useLocation(), [open, setOpen] = useState(false)
  const [branch, setB] = useState<number | ''>(() => (s.user.all_branches ? Number(sessionStorage.getItem('et-branch')) || '' : ''))
  const setBranch = (b: number | '') => { setB(b); try { sessionStorage.setItem('et-branch', String(b)) } catch { /* private window */ } }
  const can = useCallback((p: string) => s.user.permissions.includes('*') || s.user.permissions.includes(p), [s])
  useEffect(() => { setOpen(false); notes.reload(); scrollTo(0, 0) }, [loc.pathname])
  const flip = () => { const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; document.documentElement.dataset.theme = t; try { localStorage.setItem('et-theme', t) } catch { /* private window */ } }
  if (!look.data) return <div className="page"><Err e={look.error} /></div>
  const items = MENU.flatMap(m => m[1]).filter(i => can(i[2])), n = notes.data?.rows ?? []
  const brand = s.settings.company
  return <AppCtx.Provider value={{ me: s.user, settings: s.settings, today: s.today, look: look.data, branch, setBranch, reloadLook: look.reload, reloadMe: reload, can }}>
    <div className="frame">
      {open && <button className="scrim noprint" aria-label="Close menu" onClick={() => setOpen(false)} />}
      <aside className={`side ${open ? 'open' : ''}`}><Link className="brandmark" to="/">{brand?.logo_file_id ? <img src="/api/brand/logo" alt="" /> : <img src="/icon.svg" alt="" />}<div><b>{brand?.name ?? 'Emarah Travel'}</b><span>{s.user.all_branches ? 'All branches' : s.user.branch_name}</span></div></Link>
        <nav aria-label="Main">{MENU.map(([g, l]) => { const v = l.filter(i => can(i[2])); return v.length ? <div key={g}>{g && <h2>{g}</h2>}{v.map(([to, t]) => <NavLink key={to} to={to} end={to === '/' || to === '/cashbook'} className={({ isActive }) => (isActive ? 'on' : '')}>{t}</NavLink>)}</div> : null })}</nav></aside>
      <div className="area"><header className="top"><button className="btn bare slim menu-btn" aria-label="Open menu" onClick={() => setOpen(true)}><Icon n="menu" /></button><GlobalSearch /><div className="grow" />
        {s.user.all_branches && look.data.branches.length > 1 && <select className="input" style={{ width: 170 }} aria-label="Branch" value={branch} onChange={e => setBranch(Number(e.target.value) || '')}><option value="">All branches</option>{look.data.branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}</select>}
        <Pop button={p => <button className="btn bare slim" aria-label={`Notifications, ${n.length}`} {...p}><Icon n="bell" />{n.length > 0 && <span className="tag bad">{n.length}</span>}</button>}>{n.length ? n.map((x: any) => <Link key={x.to + x.text} to={x.to}>{x.text}</Link>) : <div className="muted" style={{ padding: 10 }}>Nothing needs your attention</div>}</Pop>
        <button className="btn bare slim" aria-label="Light or dark" onClick={flip}><Icon n="sun" /></button>
        <Pop button={p => <button className="btn bare slim" aria-label="Your account" {...p}><Icon n="user" /><span className="who">{s.user.name}</span></button>}><div style={{ padding: '8px 10px' }}><b>{s.user.name}</b><div className="small muted">{s.user.role}, {s.user.branch_name}</div></div><Link to="/profile">Profile and password</Link><button onClick={async () => { await api.post('/logout').catch(() => {}); location.href = '/' }}>Sign out</button></Pop></header>
        <main className="page"><Routes>{items.map(([to, , , el]) => <Route key={to} path={to} element={el()} />)}{can('sales.view') || can('due.view') ? <Route path="/sales/:id" element={<Invoice />} /> : null}{can('clients.view') && <Route path="/clients/:id" element={<Client />} />}<Route path="/profile" element={<Ad.Profile />} />
          <Route path="*" element={loc.pathname === '/' && items[0] ? <Navigate to={items[0][0]} replace /> : <><Head title="This page is not available" note="It does not exist, or your role does not include it." /><div><Link className="btn" to={items[0]?.[0] ?? '/profile'}>Go to the first page</Link></div></>} /></Routes></main>
        <footer className="foot"><span>{brand?.name}</span><span>Developed by <a href="https://www.emarahit.com" target="_blank" rel="noreferrer">Emarah IT</a></span></footer></div></div>
  </AppCtx.Provider>
}
function App() {
  const [s, set] = useState<any>(null)
  const load = useCallback(async () => {
    try { if ((await api.get('/setup')).needed) return set({ setup: true }); set(await api.get('/me')) } catch (e: any) { set(e.status === 401 ? { out: true } : { error: e.message }) }
  }, [])
  useEffect(() => { load(); const f = () => set({ out: true }); addEventListener('et-signed-out', f); return () => removeEventListener('et-signed-out', f) }, [])
  if (!s) return null
  if (s.error) return <div className="page"><Err e={s.error} /><div><button className="btn" onClick={load}>Try again</button></div></div>
  if (s.setup) return <Setup onIn={load} />
  if (s.out) return <SignIn onIn={load} />
  if (s.user.must_change_password) return <div className="page"><PasswordForm first onDone={load} /></div>
  return <Shell s={s} reload={load} />
}
createRoot(document.getElementById('root')!).render(<BrowserRouter><App /><Toasts /></BrowserRouter>)
