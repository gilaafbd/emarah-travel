import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { one, pool, rows, tx } from '../db.ts'
import { bad, f, like, page, parse, r2, route, scopeBranch, Where } from '../http.ts'
import { audit } from '../ledger.ts'
import { mapColumns, num, readSheet, toDate } from '../sheets.ts'

export type GdsTicket = { source: string; doc_type: string; pnr: string; ticket_no: string; passenger: string; airline_code: string; route: string; issue_date: string | null; flight_date: string | null; return_date: string | null; base_fare: number; total: number; currency: string }
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']

/** Read an Amadeus AIR interface record. One ticket per passenger in the file. */
export function parseAir(text: string): GdsTicket[] {
  const lines = text.split(/\r?\n|\r/).map(l => l.trimEnd()).filter(Boolean)
  if (!lines.some(l => /^AIR-/.test(l)) && !lines.some(l => /^MUC1A/.test(l))) return []
  const find = (re: RegExp) => lines.map(l => l.match(re)).find(Boolean) as RegExpMatchArray | undefined
  const pnr = find(/^MUC1A\s*([A-Z0-9]{6})/)?.[1] ?? ''
  const airline = find(/^A-[^;]*;([A-Z0-9]{2})/)?.[1] ?? ''
  const issued = find(/^D-(?:\d{6};){2}(\d{6})/)?.[1] ?? find(/^D-(\d{6})/)?.[1]
  const issue = issued ? `20${issued.slice(0, 2)}-${issued.slice(2, 4)}-${issued.slice(4, 6)}` : null
  const isVoid = lines.some(l => /^AMD\b.*VOID/.test(l)), isRefund = lines.some(l => /^RFD/.test(l)), isEmd = lines.some(l => /^EMD\d/.test(l))
  const legs = lines.filter(l => /^[HU]-\d/.test(l)).map(l => {
    const p = l.split(';')
    const d = l.match(/\b(\d{2})(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\d{4}\b/)
    let date: string | null = null
    if (d) {
      let y = issue ? +issue.slice(0, 4) : new Date().getFullYear()
      const m = MON.indexOf(d[2]) + 1
      if (issue && m < +issue.slice(5, 7)) y++ // flights early in the year on tickets issued late in the previous one
      date = `${y}-${String(m).padStart(2, '0')}-${d[1]}`
    }
    return { from: (p[1] ?? '').trim().slice(-3), to: (p[3] ?? '').trim().slice(0, 3), date }
  }).filter(l => /^[A-Z]{3}$/.test(l.from) && /^[A-Z]{3}$/.test(l.to))
  const route: string[] = []
  for (const l of legs) { if (route.at(-1) !== l.from) route.push(l.from); route.push(l.to) }
  const k = lines.find(l => /^K-/.test(l)) ?? ''
  const amounts = [...k.matchAll(/([A-Z]{3})\s*(\d+(?:\.\d+)?)/g)].map(m => ({ cur: m[1], n: +m[2] }))
  const total = amounts.at(-1), first = amounts[0]
  // the base fare counts only when it is in the same currency as the total
  const base = [...amounts].slice(0, -1).reverse().find(a => a.cur === total?.cur)?.n ?? (first && first.cur === total?.cur && amounts.length > 1 ? first.n : 0)
  const out: GdsTicket[] = []
  let pax = ''
  for (const l of lines) {
    const i = l.match(/^I-\d+;(?:\d{2})?([^;(]+)/)
    if (i) pax = i[1].trim()
    const t = l.match(/^(?:T-[A-Z]?|TMC?D?[A-Z]?-?)(\d{3})-?(\d{10})/)
    if (t) out.push({ source: 'AMADEUS_AIR', doc_type: isVoid ? 'VOID' : isRefund ? 'REFUND' : isEmd ? 'EMD' : 'TICKET', pnr, ticket_no: `${t[1]}-${t[2]}`, passenger: pax, airline_code: airline, route: route.join('-'), issue_date: issue,
      flight_date: legs[0]?.date ?? null, return_date: legs.length > 1 && route[0] === route.at(-1) ? legs.at(-1)!.date : null, base_fare: base, total: total?.n ?? 0, currency: total?.cur ?? '' })
  }
  return out
}

const COLS = { ticket_no: /ticket|document|emd/i, pnr: /^(gds )?pnr|locator/i, passenger: /passenger|pax|^name/i, airline: /airline|carrier/i, route: /route|sector|itinerary/i, issue_date: /issue|sales? date|^date$/i, flight_date: /flight|travel|departure/i, return_date: /return/i, base_fare: /base|^fare$/i, total: /total|net|cost|amount/i, currency: /currency|^cur/i }
export function parseTable(sheet: any[][]): GdsTicket[] {
  const m = mapColumns(sheet, COLS)
  if (m.map.ticket_no === undefined || m.map.total === undefined) throw bad('The file needs at least "Ticket No" and "Total" columns')
  const g = (r: any[], k: string) => (m.map[k] === undefined ? '' : r[m.map[k]] ?? '')
  return sheet.slice(m.row + 1).map(r => ({ source: 'FILE', doc_type: 'TICKET', pnr: String(g(r, 'pnr')).trim(), ticket_no: String(g(r, 'ticket_no')).trim(), passenger: String(g(r, 'passenger')).trim(), airline_code: String(g(r, 'airline')).trim().toUpperCase().slice(0, 2), route: String(g(r, 'route')).trim().toUpperCase(), issue_date: toDate(g(r, 'issue_date')), flight_date: toDate(g(r, 'flight_date')), return_date: toDate(g(r, 'return_date')), base_fare: r2(num(g(r, 'base_fare'))), total: r2(num(g(r, 'total'))), currency: String(g(r, 'currency')).trim().toUpperCase().slice(0, 3) })).filter(t => t.ticket_no)
}

export default async function gds(app: FastifyInstance) {
  route(app, 'GET', '/gds', 'gds.view', async ({ user, q }) => {
    const w = new Where().when(scopeBranch(user, q), 'g.branch_id = ?').when(q.status && q.status !== 'ALL' ? q.status : null, 'g.status = ?').when(q.source, 'g.source = ?').when(like(q.search), '(g.pnr ilike ? or g.ticket_no ilike ? or g.passenger ilike ? or g.route ilike ?)')
    const br = scopeBranch(user, q)
    return {
      rows: await rows(pool, `select g.*, a.name airline_name, a.id airline_id, s.id sale_id, s.invoice_no from gds_items g left join airlines a on a.code=g.airline_code left join sales s on s.gds_item_id=g.id and s.deleted_at is null ${w} order by g.id desc ${page(q)}`, w.args),
      total: (await one(pool, `select count(*)::int n from gds_items g ${w}`, w.args))!.n,
      summary: await one(pool, `select count(*) filter (where status='PENDING')::int pending, count(*) filter (where status='CONVERTED')::int converted from gds_items where $1::int is null or branch_id=$1`, [br]),
      sources: (await rows(pool, 'select distinct source from gds_items order by 1')).map(r => r.source),
    }
  })
  route(app, 'POST', '/gds/import', 'gds.manage', async ({ user, req }) => {
    const up = await req.file()
    if (!up) throw bad('Choose a file')
    const buf = await up.toBuffer(), name = up.filename
    const tickets = /\.(xlsx|csv|xls)$/i.test(name) ? parseTable(await readSheet(buf, name)) : parseAir(buf.toString('latin1'))
    if (!tickets.length) throw bad(`No ticket was found in "${name}". Amadeus AIR files, .xlsx and .csv are supported.`)
    return tx(async c => {
      let added = 0
      for (const t of tickets.slice(0, 5000)) {
        const r = await c.query(`insert into gds_items (source, doc_type, pnr, ticket_no, passenger, airline_code, route, issue_date, flight_date, return_date, base_fare, total, currency, file_name, branch_id, created_by)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) on conflict do nothing`, [t.source, t.doc_type, t.pnr, t.ticket_no, t.passenger, t.airline_code, t.route, t.issue_date, t.flight_date, t.return_date, t.base_fare, t.total, t.currency, name.slice(0, 200), user.branch_id, user.id])
        added += r.rowCount ?? 0
      }
      if (added) await audit(c, user, 'IMPORT', 'gds', '', `${added} GDS ticket(s) from ${name}`)
      return { found: tickets.length, added }
    })
  })
  route(app, 'POST', '/gds/ignore', 'gds.manage', async ({ user, body }) => tx(async c => {
    const b = parse(z.object({ ids: z.array(f.id).min(1).max(1000), restore: f.bool }), body)
    const r = await c.query(`update gds_items set status=$2 where id=any($1) and status=$3 and ($4::int is null or branch_id=$4)`, [b.ids, b.restore ? 'PENDING' : 'IGNORED', b.restore ? 'IGNORED' : 'PENDING', user.all_branches ? null : user.branch_id])
    await audit(c, user, 'UPDATE', 'gds', '', `${r.rowCount} GDS ticket(s) ${b.restore ? 'put back in the queue' : 'removed from the queue'}`)
    return { count: r.rowCount }
  }))
}
