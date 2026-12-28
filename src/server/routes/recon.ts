import type { FastifyInstance } from 'fastify'
import { extractText, getDocumentProxy } from 'unpdf'
import { one, pool, rows, tx } from '../db.ts'
import { assertBranch, bad, like, notFound, page, r2, route, scopeBranch, Where } from '../http.ts'
import { audit, nextNo } from '../ledger.ts'
import { digits, mapColumns, num, readSheet, ticketKey, toDate, type Cell } from '../sheets.ts'

export type FileRow = { row: number; date: string | null; ref: string; text: string; amount: number; balance: number | null }
export type SoftRow = { id: number; date: string; ref: string; text: string; amount: number; voucher: string; extra?: string }
export type Item = { row_no: number | null; idate: string | null; reference: string; description: string; file_amount: number | null; soft_amount: number | null; diff: number; status: string; match_voucher: string; soft_id?: number }

const BANK = { date: /date|تاريخ/i, text: /description|narration|details|particular|memo|remark|البيان/i, ref: /ref|transaction (no|id)|trx|cheque|voucher/i, credit: /^credit|deposit|money in|دائن/i, debit: /^debit|withdraw|money out|مدين/i, amount: /^(transaction )?amount/i, balance: /balance|رصيد/i }
const PORTAL = { date: /date/i, ref: /ticket|document|emd|invoice|ref/i, pnr: /pnr|locator/i, text: /passenger|pax|name|description|particular|detail/i, type: /^type|transaction type|status/i, debit: /^debit|issue amount|purchase/i, credit: /^credit|refund amount/i, amount: /amount|net|total|payable|fare/i, balance: /balance/i }

export function statementRows(sheet: Cell[][], cols: Record<string, RegExp>, portal: boolean): FileRow[] {
  const m = mapColumns(sheet, cols)
  const has = (k: string) => m.map[k] !== undefined
  if (!has('date') || (!has('amount') && !has('credit') && !has('debit'))) throw bad('The file needs a date column and an amount (or debit / credit) column')
  if (portal && !has('ref')) throw bad('The file needs a ticket or document number column')
  const g = (r: Cell[], k: string) => (has(k) ? r[m.map[k]] : null)
  return sheet.slice(m.row + 1).map((r, i) => {
    let amount = has('credit') || has('debit') ? num(g(r, 'credit')) - num(g(r, 'debit')) : num(g(r, 'amount'))
    if (portal) {
      // on a portal statement an issue is money we owe (+) and a refund comes back (−)
      amount = has('credit') || has('debit') ? -amount : amount
      if (/refund|rfnd|credit/i.test(String(g(r, 'type') ?? '')) && amount > 0) amount = -amount
    }
    return { row: m.row + 2 + i, date: toDate(g(r, 'date')), ref: String(g(r, 'ref') ?? '').trim(), text: [g(r, 'text'), g(r, 'pnr')].filter(Boolean).join(', ').slice(0, 300), amount: r2(amount), balance: has('balance') && g(r, 'balance') != null && g(r, 'balance') !== '' ? num(g(r, 'balance')) : null }
  }).filter(r => r.date && r.amount)
}

/** Ticket lines of a BSP billing PDF: carrier number, document number, and the last amount on the line. */
export function bspRows(text: string): FileRow[] {
  const out: FileRow[] = []
  let kind = 1
  text.split(/\n/).forEach((l, i) => {
    if (/\*{0,3}\s*(REFUNDS|CREDIT MEMOS)\b/i.test(l)) kind = -1
    else if (/\*{0,3}\s*(ISSUES|DEBIT MEMOS)\b/i.test(l)) kind = 1
    const m = l.match(/\b(\d{3})[\s-]+(?:([A-Z]{3,4})[\s]+)?(\d{10})\b(.*)$/)
    if (!m) return
    const amounts = [...m[4].matchAll(/-?\d{1,3}(?:,\d{3})*\.\d{2}-?|-?\d+\.\d{2}-?/g)].map(x => { const s = x[0]; const n = num(s.replace(/-$/, '')); return s.endsWith('-') ? -n : n })
    if (!amounts.length) return
    const n = amounts.at(-1)!
    out.push({ row: i + 1, date: toDate(m[4].match(/\b\d{1,2}[A-Z]{3}\d{2,4}\b|\b\d{2}\/\d{2}\/\d{2,4}\b/i)?.[0]), ref: `${m[1]}-${m[3]}`, text: m[2] ?? '', amount: r2(/^(RFND|ACMA?|ACM.)$/.test(m[2] ?? '') || kind < 0 ? -Math.abs(n) : n), balance: null })
  })
  return out
}

const days = (a: string | null, b: string) => (a ? Math.abs(Date.parse(a) - Date.parse(b)) / 86400000 : 99)
const line = (x: FileRow | null, s: SoftRow | null, status: string): Item => ({ row_no: x?.row ?? null, idate: x?.date ?? s?.date ?? null, reference: x?.ref || s?.ref || '', description: x?.text || s?.text || '', file_amount: x?.amount ?? null, soft_amount: s?.amount ?? null, diff: r2((x?.amount ?? 0) - (s?.amount ?? 0)), status, match_voucher: s?.voucher ?? '', soft_id: s?.id })

/** Bank lines pair by exact amount: first those sharing a reference, then the nearest date within 4 days. Each entry is used once. */
export function matchBank(file: FileRow[], soft: SoftRow[]): Item[] {
  const free = new Set(soft), out: Item[] = [], rest: FileRow[] = []
  const shares = (x: FileRow, s: SoftRow) => { const hay = `${x.ref} ${x.text}`.toUpperCase(); return [s.ref, s.voucher, ...(s.extra ?? '').split(' ')].some(r => r.length >= 5 && hay.includes(r.toUpperCase())) }
  for (const x of file) {
    const s = [...free].find(s => s.amount === x.amount && days(x.date, s.date) <= 15 && shares(x, s))
    if (s) { free.delete(s); out.push(line(x, s, 'MATCHED')) } else rest.push(x)
  }
  for (const x of rest) {
    const s = [...free].filter(s => s.amount === x.amount && days(x.date, s.date) <= 4).sort((a, b) => days(x.date, a.date) - days(x.date, b.date))[0]
    if (s) { free.delete(s); out.push(line(x, s, 'MATCHED')) } else out.push(line(x, null, 'ONLY_IN_FILE'))
  }
  for (const s of free) out.push(line(null, s, 'ONLY_IN_SOFTWARE'))
  return out
}
/** Ticket lines pair by document number and direction (issue or refund); a different amount is reported, not hidden. */
export function matchTickets(file: FileRow[], soft: SoftRow[]): Item[] {
  const free = new Set(soft), out: Item[] = []
  for (const x of file) {
    const k = ticketKey(x.ref)
    const c = [...free].filter(s => ticketKey(s.ref) === k && Math.sign(s.amount) === Math.sign(x.amount))
    const s = c.find(s => s.amount === x.amount) ?? c[0]
    if (s) { free.delete(s); out.push(line(x, s, Math.abs(s.amount - x.amount) < 0.01 ? 'MATCHED' : 'AMOUNT_DIFF')) } else out.push(line(x, null, 'ONLY_IN_FILE'))
  }
  for (const s of free) out.push(line(null, s, 'ONLY_IN_SOFTWARE'))
  return out
}
const summarize = (items: Item[]) => {
  const s: any = { file_total: 0, soft_total: 0 }
  for (const k of ['MATCHED', 'AMOUNT_DIFF', 'ONLY_IN_FILE', 'ONLY_IN_SOFTWARE']) s[k] = items.filter(i => i.status === k).length
  s.file_total = r2(items.reduce((n, i) => n + (i.file_amount ?? 0), 0)); s.soft_total = r2(items.reduce((n, i) => n + (i.soft_amount ?? 0), 0)); s.difference = r2(s.file_total - s.soft_total)
  return s
}

export default async function recon(app: FastifyInstance) {
  route(app, 'POST', '/recon', 'recon.manage', async ({ user, req }) => {
    const up = await req.file()
    if (!up) throw bad('Choose a file')
    const buf = await up.toBuffer()
    const F = (k: string) => (up.fields[k] as any)?.value as string | undefined
    const kind = F('kind') as 'BANK' | 'VENDOR' | 'IATA', preview = F('preview') === '1', auto = F('auto_verify') === '1'
    if (!['BANK', 'VENDOR', 'IATA'].includes(kind)) throw bad('Choose the type of statement')

    let file: FileRow[]
    if (/\.pdf$/i.test(up.filename)) {
      if (kind !== 'IATA') throw bad('Upload an Excel or CSV statement')
      let text = ''
      try {
        const pdf = await getDocumentProxy(new Uint8Array(buf))
        text = await pdfLines(pdf) || (await extractText(pdf, { mergePages: true })).text
      } catch { throw bad('This PDF could not be read') }
      file = bspRows(text)
      if (!file.length) throw bad('No ticket lines were found in this PDF. If it is a scan, use the Excel or CSV version of the bill.')
    } else file = statementRows(await readSheet(buf, up.filename), kind === 'BANK' ? BANK : PORTAL, kind !== 'BANK')
    if (!file.length) throw bad('No transactions were found in this file')

    const ds = file.map(r => r.date).filter(Boolean).sort() as string[]
    const from = F('from') || ds[0], to = F('to') || ds.at(-1)
    if (!from || !to || !/^\d{4}-\d\d-\d\d$/.test(from) || !/^\d{4}-\d\d-\d\d$/.test(to)) throw bad('Choose the period of this statement')
    file = file.filter(r => !r.date || (r.date >= from && r.date <= to))

    return tx(async c => {
      let items: Item[], account: any = null, vendor: any = null, branch = user.branch_id
      const open = async (entity: string, id: number, sign: number, br: number | null) => {
        const r = await one(c, `select coalesce(sum(debit-credit) filter (where jdate<$3),0)*$5 o, coalesce(sum(debit-credit),0)*$5 c from v_ledger where entity=$1 and entity_id=$2 and jdate<=$4 and ($6::int is null or branch_id=$6)`, [entity, id, from, to, sign, br])
        return [r!.o, r!.c]
      }
      let soft: SoftRow[], soft_open: number | null = null, soft_close: number | null = null
      if (kind === 'BANK') {
        account = await one(c, `select * from accounts where id=$1 and kind<>'CASH'`, [Number(F('account_id')) || 0])
        if (!account) throw bad('Choose the bank account')
        assertBranch(user, account.branch_id)
        branch = account.branch_id
        soft = await rows(c, `select l.line_id id, l.jdate date, l.reference_no ref, l.narration text, (l.debit-l.credit)::float8 amount, l.voucher_no voucher,
            (select string_agg(s.pnr || ' ' || s.ticket_no || ' ' || s.invoice_no, ' ') from allocations a join sales s on s.id=a.sale_id where l.ref_table='receipts' and a.source='RECEIPT' and a.source_id=l.ref_id) extra
          from v_ledger l where l.entity='ACCOUNT' and l.entity_id=$1 and l.jdate between $2 and $3 and l.module<>'OPENING' order by l.jdate, l.line_id`, [account.id, from, to]);
        [soft_open, soft_close] = await open('ACCOUNT', account.id, 1, null)
        items = matchBank(file, soft)
      } else {
        const vid = Number(F('vendor_id')) || 0
        if (vid) vendor = await one(c, 'select * from vendors where id=$1', [vid])
        else {
          // the vendor with the most of this file's tickets is the one the statement is from
          const keys = file.map(x => digits(x.ref).slice(0, 13).slice(-10)).filter(k => k.length === 10)
          vendor = await one(c, `select v.*, count(*) n from sales s join vendors v on v.id=s.vendor_id where s.deleted_at is null and right(left(regexp_replace(s.ticket_no,'\\D','','g'),13),10) = any($1) group by v.id order by n desc limit 1`, [keys])
        }
        if (!vendor) throw bad('Choose the vendor. It could not be recognised from the tickets in this file.')
        const br = kind === 'IATA' && user.all_branches ? null : user.all_branches ? null : user.branch_id
        soft = await rows(c, `select id, sale_date date, ticket_no ref, passenger_name text, (case when category='REFUND' then -agent_refund else cost end)::float8 amount, invoice_no voucher from sales
          where deleted_at is null and op_status<>'VOIDED' and vendor_id=$1 and sale_date between $2 and $3 and ($4::int is null or branch_id=$4) and (cost>0 or agent_refund>0) order by sale_date, id`, [vendor.id, from, to, br]);
        [soft_open, soft_close] = await open('VENDOR', vendor.id, -1, br)
        items = matchTickets(file, soft)
      }
      const summary = summarize(items)
      const withBal = file.filter(r => r.balance !== null)
      const file_open = withBal.length ? r2(withBal[0].balance! - (kind === 'BANK' ? withBal[0].amount : -withBal[0].amount)) : null, file_close = withBal.length ? withBal.at(-1)!.balance : null
      const result = { kind, account_id: account?.id, period_from: from, period_to: to, file_name: up.filename, account_name: account?.name, vendor_name: vendor?.name, file_opening: file_open, file_closing: file_close, soft_opening: soft_open, soft_closing: soft_close, summary }
      if (preview) return { ...result, items: items.slice(0, 3000), preview: true }

      const no = await nextNo(c, 'REC')
      const b = await one(c, `insert into recon_batches (batch_no, kind, branch_id, account_id, vendor_id, file_name, period_from, period_to, file_opening, file_closing, soft_opening, soft_closing, summary, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning id`,
        [no, kind, branch, account?.id ?? null, vendor?.id ?? null, up.filename.slice(0, 200), from, to, file_open, file_close, soft_open, soft_close, JSON.stringify(summary), user.id])
      const cols = ['row_no', 'idate', 'reference', 'description', 'file_amount', 'soft_amount', 'diff', 'status', 'match_voucher'] as const
      await c.query(`insert into recon_items (batch_id, ${cols.join(',')}) select $1, * from unnest($2::int[],$3::date[],$4::text[],$5::text[],$6::numeric[],$7::numeric[],$8::numeric[],$9::text[],$10::text[])`, [b!.id, ...cols.map(k => items.map(i => i[k]))])
      let verified = 0
      if (kind === 'BANK' && auto) {
        const v = items.filter(i => i.status === 'MATCHED').map(i => i.match_voucher)
        verified = (await c.query(`update receipts set verify_status='VERIFIED', verified_by=$2, verified_at=now(), verify_note=$3 where receipt_no=any($1) and verify_status='PENDING' and deleted_at is null`, [v, user.id, `Bank statement ${no}`])).rowCount ?? 0
      }
      await audit(c, user, 'CREATE', 'recon', b!.id, `${kind} reconciliation ${no}, ${up.filename}, difference ${summary.difference.toFixed(2)}`)
      return { ...result, id: b!.id, batch_no: no, verified, items: items.slice(0, 3000) }
    })
  })

  route(app, 'GET', '/recon', 'recon.view', async ({ user, q }) => {
    const w = new Where().add('r.deleted_at is null').when(scopeBranch(user, q), 'r.branch_id = ?').when(q.kind, 'r.kind = ?').when(like(q.search), '(r.file_name ilike ? or r.batch_no ilike ? or v.name ilike ? or a.name ilike ?)')
    const from = `from recon_batches r left join vendors v on v.id=r.vendor_id left join accounts a on a.id=r.account_id left join users u on u.id=r.created_by ${w}`
    return { rows: await rows(pool, `select r.*, v.name vendor_name, a.name account_name, u.name created_by_name ${from} order by r.id desc ${page(q)}`, w.args), total: (await one(pool, `select count(*)::int n ${from}`, w.args))!.n }
  })
  route(app, 'GET', '/recon/:id', 'recon.view', async ({ user, id }) => {
    const b = await one(pool, 'select r.*, v.name vendor_name, a.name account_name from recon_batches r left join vendors v on v.id=r.vendor_id left join accounts a on a.id=r.account_id where r.id=$1 and r.deleted_at is null', [id])
    if (!b) throw notFound('Batch')
    assertBranch(user, b.branch_id)
    return { ...b, items: await rows(pool, `select * from recon_items where batch_id=$1 order by array_position(array['AMOUNT_DIFF','ONLY_IN_FILE','ONLY_IN_SOFTWARE','MATCHED'], status), id`, [id]) }
  })
  route(app, 'DELETE', '/recon/:id', 'recon.manage', async ({ user, id }) => tx(async c => {
    const b = await one(c, 'select * from recon_batches where id=$1 and deleted_at is null', [id])
    if (!b) throw notFound('Batch')
    assertBranch(user, b.branch_id)
    await c.query('update recon_batches set deleted_at=now() where id=$1', [id])
    await audit(c, user, 'DELETE', 'recon', id, `Reconciliation ${b.batch_no} deleted`)
  }))
}

/** Text of a PDF with the pieces that sit on one printed line joined back together. */
async function pdfLines(pdf: any): Promise<string> {
  const out: string[] = []
  for (let p = 1; p <= Math.min(pdf.numPages, 400); p++) {
    const { items } = await (await pdf.getPage(p)).getTextContent()
    const by = new Map<number, { x: number; s: string }[]>()
    for (const i of items as any[]) {
      if (!i.str?.trim()) continue
      const y = Math.round(i.transform[5])
      const k = [y, y - 1, y + 1].find(v => by.has(v)) ?? y
      by.set(k, [...(by.get(k) ?? []), { x: i.transform[4], s: i.str }])
    }
    for (const [, l] of [...by].sort((a, b) => b[0] - a[0])) out.push(l.sort((a, b) => a.x - b.x).map(i => i.s).join(' '))
  }
  return out.join('\n')
}
