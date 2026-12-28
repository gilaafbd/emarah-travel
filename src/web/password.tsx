import { useState } from 'react'
import { api } from './api.ts'
import { Err } from './ui.tsx'

export function PasswordForm({ onDone, first }: { onDone: () => void; first?: boolean }) {
  const [v, set] = useState<any>({}), [e, setE] = useState('')
  const F = (k: string, l: string, auto: string) => <div className="f"><label htmlFor={k}>{l}</label><input id={k} className="input" required type="password" autoComplete={auto} value={v[k] ?? ''} onChange={x => set({ ...v, [k]: x.target.value })} /></div>
  return <form className="stack" style={{ maxWidth: 400 }} onSubmit={async ev => { ev.preventDefault(); setE(''); if (v.next !== v.again) return setE('The two new passwords are not the same'); try { await api.post('/me/password', v); set({}); onDone() } catch (x: any) { setE(x.message) } }}>
    {first && <><h1>Choose your own password</h1><p className="muted">You were given a first password. Set a new one that only you know.</p></>}{F('current', 'Current password', 'current-password')}{F('next', 'New password, at least 10 characters', 'new-password')}{F('again', 'New password again', 'new-password')}<Err e={e} /><button className="btn main">Save password</button></form>
}
