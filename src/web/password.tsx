import { useState } from 'react'
import { api } from './api.ts'
import { Err } from './ui.tsx'

export function PasswordForm({ onDone, first }: { onDone: () => void; first?: boolean }) {
  const [v, set] = useState<any>({}), [e, setE] = useState('')
  const F = (k: string, l: string, auto: string) => <div className="f"><label htmlFor={k}>{l}</label><input id={k} className="input" required type="password" autoComplete={auto} value={v[k] ?? ''} onChange={x => set({ ...v, [k]: x.target.value })} /></div>
  return <form className="stack" style={{ maxWidth: 400 }} onSubmit={async ev => { ev.preventDefault(); setE(''); if (v.next !== v.again) return setE('The two new passwords are not the same'); try { await api.post('/me/password', v); set({}); onDone() } catch (x: any) { setE(x.message) } }}>
    {first && <><h1>Choose your own password</h1><p className="muted">You were given a first password. Set a new one that only you know.</p></>}{F('current', 'Current password', 'current-password')}{F('next', 'New password, at least 10 characters', 'new-password')}{F('again', 'New password again', 'new-password')}<Err e={e} /><button className="btn main">Save password</button></form>
}

export function Forgot({ onBack }: { onBack: () => void }) {
  const [u, set] = useState(''), [e, setE] = useState(''), [sent, setSent] = useState(false)
  return <form onSubmit={async ev => { ev.preventDefault(); setE(''); try { await api.post('/forgot', { username: u }); setSent(true) } catch (x: any) { setE(x.message) } }}><h1>Forgot your password?</h1>
    {sent ? <p>If this account has an e-mail address, a link is on its way. It works for 30 minutes.</p> : <><p className="muted">Write your user name or e-mail. You get a link to set a new password.</p><div className="f"><label htmlFor="fu">User name or email</label><input id="fu" className="input" required autoFocus autoComplete="username" value={u} onChange={x => set(x.target.value)} /></div><Err e={e} /><button className="btn main">Send the link</button></>}
    <button type="button" className="btn bare" onClick={onBack}>Back to sign in</button></form>
}
export function Reset() {
  const token = location.hash.slice(1), [v, set] = useState({ a: '', b: '' }), [e, setE] = useState(''), [done, setDone] = useState(false)
  if (done) return <form><h1>Your new password is set</h1><p>You can sign in with it now.</p><a className="btn main" href="/">Sign in</a></form>
  return <form onSubmit={async ev => { ev.preventDefault(); if (v.a !== v.b) return setE('The two new passwords are not the same'); setE(''); try { await api.post('/reset', { token, password: v.a }); setDone(true) } catch (x: any) { setE(x.message) } }}><h1>Set a new password</h1>
    <div className="f"><label htmlFor="r1">New password, at least 10 characters</label><input id="r1" className="input" type="password" required autoComplete="new-password" value={v.a} onChange={x => set({ ...v, a: x.target.value })} /></div><div className="f"><label htmlFor="r2">New password again</label><input id="r2" className="input" type="password" required autoComplete="new-password" value={v.b} onChange={x => set({ ...v, b: x.target.value })} /></div><Err e={e} /><button className="btn main">Save password</button></form>
}
