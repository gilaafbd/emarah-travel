import { useEffect, useState, type ReactNode } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { api, day, money, useApi, waLink, words } from '../api.ts'
import { inLang, loadBengali, tr, type Lang } from '../i18n.ts'
import { Err, FormDialog, Icon, label, toast, useApp } from '../ui.tsx'
import { invoiceSettings } from '../invoice-settings.ts'

/** The top of every printed document: the agency on the left, the branch's contact on the right. */
export const PaperHead = ({ branch, extra }: { branch: any; extra?: ReactNode }) => {
  const { settings } = useApp(), co = settings.company ?? {}
  return <header className="inv-head"><div className="row" style={{ alignItems: 'flex-start' }}>{co.logo_file_id && <img className="logo" src="/api/brand/logo" alt="" />}<div><h2 translate="no">{co.name}</h2><div className="muted">{branch.name}</div>{co.vat_no && <div className="small">VAT {co.vat_no}</div>}</div></div>
    <div className="row" style={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}><div className="right small">{(branch.address || co.address1) && <div>{branch.address || [co.address1, co.address2].filter(Boolean).join(', ')}</div>}{(branch.phone || co.mobile) && <div>{branch.phone || co.mobile}</div>}{(branch.email || co.email) && <div>{branch.email || co.email}</div>}{co.website && <div>{co.website}</div>}{co.extra && <div>{co.extra}</div>}</div>{extra}</div></header>
}
/** What papers and messages to clients have in common: their settings, their language and the agency's name. */
export function usePaper() {
  const { settings } = useApp(), cfg = invoiceSettings(settings.invoice), lang: Lang = cfg.language === 'bn' ? 'bn' : 'en', [, loaded] = useState(false)
  useEffect(() => { if (lang === 'bn') loadBengali().then(() => loaded(true)) }, [lang])
  return { cfg, lang, agency: settings.company?.name ?? '' }
}
/** Buttons above a printed document. */
export const PaperBar = ({ back, children, print: p = 'Print' }: { back: string; children?: ReactNode; print?: string }) => {
  const nav = useNavigate()
  return <div className="head noprint"><button className="btn" onClick={() => (history.length > 1 ? nav(-1) : nav(back))}><Icon n="back" size={16} />Back</button><div className="grow" />{children}<button className="btn main" onClick={() => print()}><Icon n="print" />{p}</button></div>
}
export const WhatsApp = ({ mobile, text, slim }: { mobile: string; text: () => string; slim?: boolean }) => { const { lang } = usePaper(), to = waLink(mobile, inLang(lang, () => text().split('\n').map(tr).join('\n'))); return to ? <a className={`btn ${slim ? 'slim' : ''}`} href={to} target="_blank" rel="noreferrer"><Icon n="chat" size={slim ? 16 : 18} />WhatsApp</a> : null }
export function SendMail({ sale, email, onClose }: { sale: any; email: string; onClose: () => void }) {
  return <FormDialog size="narrow" title={`E-mail ${sale.invoice_no}`} action="Send e-mail" done="The e-mail is on its way" initial={{ to: email }} fields={[{ name: 'to', label: 'E-mail address', req: true, span: 12, hint: 'The invoice details are written in the message' }]} save={v => api.post(`/sales/${sale.id}/send`, v)} onClose={onClose} />
}

export function Receipt() {
  const { id } = useParams(), d = useApi(`/receipts/${id}`), { cfg, lang, agency } = usePaper()
  if (!d.data) return <Err e={d.error} />
  const { receipt: r, branch, on } = d.data, inn = r.direction === 'IN'
  return <><PaperBar back="/cashbook" print="Print receipt"><WhatsApp mobile={r.client_mobile} text={() => `${agency}\nReceipt ${r.receipt_no}, ${day(r.rdate)}\n${inn ? 'Received from' : 'Paid back to'} ${r.client_name}: ${money(r.amount)} SAR${inn ? `\nBalance due: ${money(Math.max(0, r.client_balance))} SAR` : ''}`} /></PaperBar>
    {inLang(lang, () => <article className="invoice"><PaperHead branch={branch} />
      <section className="inv-parties"><div><h3>{inn ? 'Received from' : 'Paid back to'}</h3><b translate="no">{r.client_name}</b><div className="muted">{r.client_code}</div><div>{r.client_mobile}</div></div><div className="right"><h2>{inn ? 'Money receipt' : 'Payment voucher'}</h2><div><span className="muted">Number</span> <b>{r.receipt_no}</b></div><div><span className="muted">Date</span> {day(r.rdate)}</div><div><span className="muted">Taken by</span> {r.created_by_name}</div></div></section>
      <section><div className="inv-sum">{r.currency && <div><span>{r.currency}</span><span className="num">{money(r.fx_amount)} at {r.fx_rate}</span></div>}<div><span>{label(r.method)}</span><span>{r.account_name}{r.trx_no && `, ${r.trx_no}`}</span></div><div><span>Amount</span><span className="num">{money(r.amount)} SAR</span></div></div><p className="small muted" style={{ marginTop: 8 }}>In words: {words(r.amount)}</p>{r.note && <p translate="no" style={{ marginTop: 6 }}>{r.note}</p>}</section>
      {on.length > 0 && <section><h3>{inn ? 'Paid on these invoices' : 'Paid on these refunds'}</h3><div className="tbl"><table><thead><tr><th>Invoice</th><th>Passenger</th><th>Ticket / PNR</th><th className="n">Paid now</th><th className="n">Still due</th></tr></thead><tbody>{on.map((s: any) => <tr key={s.id}><td>{s.invoice_no}</td><td>{s.passenger_name}</td><td>{[s.ticket_no, s.pnr].filter(Boolean).join(', ')}</td><td className="n">{money(s.amount)}</td><td className="n">{money(s.due)}</td></tr>)}</tbody></table></div></section>}
      {inn && <p className="right">Balance due after this payment: <b className="num">{money(Math.max(0, r.client_balance))} SAR</b></p>}
      <section className="signs"><div>{cfg.customer_label}</div><div>{cfg.auto_signature && cfg.signature_file_id && <img src={`/api/files/${cfg.signature_file_id}`} alt="" />}{cfg.authority_label}</div></section></article>)}</>
}

export function Quotation() {
  const { id } = useParams(), d = useApi(`/quotations/${id}`), { cfg, lang, agency } = usePaper(), { can } = useApp()
  if (!d.data) return <Err e={d.error} />
  const { quote: q, client, branch } = d.data
  const set = async (status: string) => { try { await api.post(`/quotations/${id}/status`, { status }); toast('Saved'); d.reload() } catch (e: any) { toast(e.message) } }
  return <><PaperBar back={`/clients/${client.id}`} print="Print quotation">{can('clients.manage') && !q.invoice_no && (q.status === 'Open' ? <><button className="btn" onClick={() => set('Accepted')}>Mark accepted</button><button className="btn" onClick={() => set('Declined')}>Mark declined</button></> : <button className="btn" onClick={() => set('Open')}>Open again</button>)}
    <WhatsApp mobile={client.mobile} text={() => `${agency}\nQuotation ${q.quote_no}: ${q.title}\n${q.items.map((i: any) => `${i.name}, ${i.qty} x ${money(i.price)}`).join('\n')}\nTotal: ${money(q.total)} SAR${q.valid_until ? `\nValid until ${day(q.valid_until)}` : ''}`} /></PaperBar>
    {inLang(lang, () => <article className="invoice"><PaperHead branch={branch} />
      <section className="inv-parties"><div><h3>Quotation for</h3><b translate="no">{client.name}</b><div className="muted">{client.code}</div><div>{client.mobile}</div>{client.address && <div>{client.address}</div>}</div><div className="right"><h2>Quotation</h2><div><span className="muted">Number</span> <b>{q.quote_no}</b></div><div><span className="muted">Date</span> {day(q.quote_date)}</div>{q.valid_until && <div><span className="muted">Valid until</span> {day(q.valid_until)}</div>}<div>{q.invoice_no ? <>Sold as {q.invoice_no}</> : q.status !== 'Open' && q.status}</div></div></section>
      <section><h3 translate="no">{q.title}</h3><div className="tbl"><table><thead><tr><th>Item</th><th className="n">Quantity</th><th className="n">Price</th><th className="n">Total (SAR)</th></tr></thead><tbody>{q.items.map((i: any, n: number) => <tr key={n}><td translate="no">{i.name}</td><td className="n">{i.qty}</td><td className="n">{money(i.price)}</td><td className="n">{money(i.qty * i.price)}</td></tr>)}</tbody></table></div></section>
      <section><div className="inv-sum"><div><span>Total</span><span className="num">{money(q.total)} SAR</span></div></div><p className="small muted" style={{ marginTop: 8 }}>In words: {words(q.total)}</p></section>
      {q.note && <section><h3>Notes</h3><p translate="no" style={{ whiteSpace: 'pre-line' }}>{q.note}</p></section>}
      <section className="signs"><div>{cfg.customer_label}</div><div>{cfg.auto_signature && cfg.signature_file_id && <img src={`/api/files/${cfg.signature_file_id}`} alt="" />}{cfg.authority_label}</div></section></article>)}</>
}
