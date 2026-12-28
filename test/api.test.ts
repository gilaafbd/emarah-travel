import assert from 'node:assert/strict'
import fs from 'node:fs'
import { after, before, test } from 'node:test'

process.env.DATABASE_URL ??= 'postgres://postgres@localhost:5544/emarah_test'
process.env.SETUP_CODE = 'test-setup-code'
process.env.COOKIE_SECURE = 'false'
process.env.UPLOAD_DIR = '/tmp/et-test-uploads'

const { pool, migrate, one, rows } = await import('../src/server/db.ts')
const { buildApp } = await import('../src/server/app.ts')
let app: Awaited<ReturnType<typeof buildApp>>
const jar: Record<string, string> = {}
const PW = 'correct horse battery'

async function call(who: string, method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) {
  const r = await app.inject({ method: method as any, url: `/api${url}`, payload: payload as any, headers: { ...(jar[who] ? { cookie: jar[who] } : {}), ...headers } })
  const c = r.cookies.find(c => c.name === 'et_session')
  if (c) jar[who] = `et_session=${c.value}`
  let body: any = r.body
  try { body = r.json() } catch { /* not json */ }
  return { status: r.statusCode, body }
}
const ok = async (who: string, method: string, url: string, payload?: unknown) => {
  const r = await call(who, method, url, payload)
  assert.equal(r.status, 200, `${method} ${url}: ${JSON.stringify(r.body)}`)
  return r.body
}
const fails = async (who: string, method: string, url: string, payload: unknown, status: number, msg?: RegExp) => {
  const r = await call(who, method, url, payload)
  assert.equal(r.status, status, `${method} ${url}: ${JSON.stringify(r.body)}`)
  if (msg) assert.match(r.body.error, msg)
}
const upload = (who: string, url: string, name: string, data: Buffer | string, fields: Record<string, string> = {}) => {
  const b = 'xxBOUNDxx', parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${b}\r\ncontent-disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`))
  return call(who, 'POST', url, Buffer.concat([...parts, Buffer.from(`--${b}\r\ncontent-disposition: form-data; name="file"; filename="${name}"\r\ncontent-type: application/octet-stream\r\n\r\n`), Buffer.from(data), Buffer.from(`\r\n--${b}--\r\n`)]), { 'content-type': `multipart/form-data; boundary=${b}` })
}
const bal = async (entity: string, id: number) => (await one(pool, 'select coalesce(sum(debit-credit),0) b from v_ledger where entity=$1 and entity_id=$2', [entity, id]))!.b
const headSum = async (key: string) => (await one(pool, 'select coalesce(sum(l.credit-l.debit),0) b from v_ledger l join heads h on h.id=l.entity_id where l.entity=$1 and h.system_key=$2', ['HEAD', key]))!.b

let D = '', cash1 = 0, bank1 = 0, cash2 = 0, vendor = 0, airline = 0, client = 0, branch2 = 0
const sale = (x: object = {}) => ({ category: 'TICKET', sale_date: D, vendor_id: vendor, airline_id: airline, pnr: 'ABC123', ticket_no: `997-${Math.floor(1e9 + Math.random() * 8e9)}`, passenger_name: 'TEST/PAX MR', mobile: '0500000001', customer_type: 'WALK_IN', sell: 1000, cost: 900, cash: 0, bank: 0, cash_account_id: cash1, bank_account_id: bank1, route: 'med-dac', ...x })

before(async () => {
  await pool.query('drop schema public cascade; create schema public')
  await migrate()
  await migrate() // a second start changes nothing
  app = await buildApp()
  D = (await one(pool, 'select current_date d'))!.d
})
after(async () => { await app.close(); await pool.end() })

test('first setup needs the code, runs once, and opens the system', async () => {
  const s = { company: 'Test Travels', branch: 'Madinah', name: 'Owner', username: 'owner', password: PW }
  assert.equal((await ok('x', 'GET', '/setup')).needed, true)
  await fails('x', 'POST', '/setup', { ...s, code: 'wrong' }, 403)
  await fails('x', 'POST', '/setup', { ...s, code: 'test-setup-code', password: 'short' }, 400, /10 characters/)
  await ok('owner', 'POST', '/setup', { ...s, code: 'test-setup-code' })
  await fails('x', 'POST', '/setup', { ...s, code: 'test-setup-code' }, 409)
  assert.equal((await ok('owner', 'GET', '/me')).user.role, 'Super Admin')
})

test('nothing opens without signing in', async () => {
  for (const u of ['/me', '/sales', '/clients', '/dashboard', '/admin/users', '/reports/overall', '/files/1', '/recon', '/lookups']) await fails('nobody', 'GET', u, undefined, 401)
  await fails('nobody', 'POST', '/login', { username: 'owner', password: 'wrong-password' }, 401)
  await fails('nobody', 'POST', '/login', { username: 'ghost', password: 'wrong-password' }, 401)
})

test('masters: branch, accounts, vendor, client', async () => {
  const l = await ok('owner', 'GET', '/lookups')
  cash1 = l.accounts[0].id; airline = l.airlines.find((a: any) => a.code === 'BG').id
  branch2 = (await ok('owner', 'POST', '/admin/branches', { name: 'Jeddah', code: 'JED' })).id
  cash2 = (await ok('owner', 'GET', '/lookups')).accounts.find((a: any) => a.branch_id === branch2).id
  bank1 = (await ok('owner', 'POST', '/admin/accounts', { name: 'Bank One', kind: 'BANK', bank_name: 'Rajhi', branch_id: l.branches[0].id, opening: 5000 })).id
  vendor = (await ok('owner', 'POST', '/admin/vendors', { name: 'B2B Portal', kind: 'PORTAL', opening: 200, opening_type: 'PAYABLE' })).id
  client = (await ok('owner', 'POST', '/clients', { name: 'Regular Co', mobile: '0555', opening: 100, opening_type: 'DUE', credit_limit: 0 })).id
  assert.equal(await bal('ACCOUNT', bank1), 5000)
  assert.equal(await bal('VENDOR', vendor), -200)
  assert.equal(await bal('CLIENT', client), 100)
  await fails('owner', 'POST', '/admin/branches', { name: 'Jeddah', code: 'XX' }, 409)
})

let t1: any
test('ticket sale, part cash and part bank, posts every side', async () => {
  t1 = await ok('owner', 'POST', '/sales', sale({ cash: 300, bank: 200 }))
  const s = (await ok('owner', 'GET', `/sales/${t1.id}`)).sale
  assert.deepEqual([s.profit, s.paid, s.due, s.pay_status, s.cash_received, s.bank_received, s.route], [100, 500, 500, 'PARTIAL', 300, 200, 'MED-DAC'])
  assert.equal(await bal('CLIENT', s.client_id), 500)
  assert.equal(await bal('VENDOR', vendor), -1100)
  assert.equal(await bal('ACCOUNT', cash1), 300)
  assert.equal(await headSum('TICKET_SALES'), 1000)
  assert.equal(await headSum('TICKET_COST'), -900)
})

test('wrong entries are refused and leave no trace', async () => {
  const n = async () => (await one(pool, 'select (select count(*) from sales) + (select count(*) from journals) + (select count(*) from receipts) + (select count(*) from clients) n'))!.n
  const before = await n()
  await fails('owner', 'POST', '/sales', sale({ cash: 1200 }), 400, /more than the selling price/)
  await fails('owner', 'POST', '/sales', sale({ cash: 10, cash_account_id: bank1 }), 400, /cash account/)
  await fails('owner', 'POST', '/sales', sale({ vendor_id: '' }), 400, /agent/)
  await fails('owner', 'POST', '/sales', sale({ sell: -5 }), 400)
  await fails('owner', 'POST', '/sales', sale({ sale_date: '2199-01-01' }), 400, /future/)
  await fails('owner', 'POST', '/sales', sale({ passenger_name: ' ' }), 400, /Passenger name/)
  await fails('owner', 'POST', '/sales', sale({ customer_type: 'REGULAR', client_id: 99999 }), 400, /client/)
  const dup = (await ok('owner', 'GET', `/sales/${t1.id}`)).sale
  await fails('owner', 'POST', '/sales', sale({ ticket_no: dup.ticket_no }), 409, /already entered/)
  assert.equal(await n(), before)
})

test('due collection settles the oldest invoice first and keeps the rest as credit', async () => {
  const a = await ok('owner', 'POST', '/sales', sale({ customer_type: 'REGULAR', client_id: client, sell: 400, cost: 350 }))
  const b = await ok('owner', 'POST', '/sales', sale({ customer_type: 'REGULAR', client_id: client, sell: 600, cost: 500 }))
  await ok('owner', 'POST', '/due/collect', { date: D, client_id: client, method: 'CASH', account_id: cash1, amount: 500 })
  assert.equal((await ok('owner', 'GET', `/sales/${a.id}`)).sale.pay_status, 'PAID')
  assert.equal((await ok('owner', 'GET', `/sales/${b.id}`)).sale.due, 500)
  await ok('owner', 'POST', '/due/collect', { date: D, client_id: client, method: 'BANK', account_id: bank1, amount: 700, currency: 'BDT', fx_rate: 0.035, fx_amount: 20000 })
  assert.equal((await ok('owner', 'GET', `/sales/${b.id}`)).sale.due, 0)
  const c = await ok('owner', 'GET', `/clients/${client}`)
  assert.equal(c.totals.credit, 200)
  assert.equal(c.client.balance, -100) // 100 opening + 1000 sold − 1200 paid
  await fails('owner', 'POST', '/due/collect', { date: D, client_id: client, method: 'BANK', account_id: bank1, amount: 700, currency: 'BDT', fx_rate: 0.035, fx_amount: 100 }, 400, /do not match/)
  // the credit is used on the next invoice when asked
  const d = await ok('owner', 'POST', '/sales', sale({ customer_type: 'REGULAR', client_id: client, sell: 300, cost: 250 }))
  assert.equal((await ok('owner', 'POST', `/clients/${client}/apply-credit`)).used, 200)
  assert.equal((await ok('owner', 'GET', `/sales/${d.id}`)).sale.due, 100)
})

test('refund: airline money, client money and our profit', async () => {
  const s = await ok('owner', 'POST', '/sales', sale({ sell: 1500, cost: 1400, cash: 1500, mobile: '0577', passenger_name: 'REFUND/PAX' }))
  const x = (await ok('owner', 'GET', `/sales/${s.id}`)).sale
  const v0 = await bal('VENDOR', vendor), c0 = await bal('ACCOUNT', cash1)
  const r = await ok('owner', 'POST', '/sales', sale({ category: 'REFUND', ticket_no: x.ticket_no, passenger_name: 'REFUND/PAX', mobile: '0577', agent_refund: 1200, client_refund: 1100, cash: 600, sell: 0, cost: 0 }))
  const rf = (await ok('owner', 'GET', `/sales/${r.id}`)).sale
  assert.deepEqual([rf.profit, rf.refund_cash, rf.refund_unpaid, rf.pay_status, rf.client_id === x.client_id], [100, 600, 500, 'REFUND DUE', true])
  assert.equal(await bal('VENDOR', vendor), v0 + 1200)
  assert.equal(await bal('ACCOUNT', cash1), c0 - 600)
  assert.equal(await bal('CLIENT', x.client_id), -500)
  await ok('owner', 'POST', '/cashbook', { type: 'CUSTOMER_REFUND', date: D, client_id: x.client_id, method: 'CASH', account_id: cash1, amount: 500 })
  assert.equal((await ok('owner', 'GET', `/sales/${r.id}`)).sale.pay_status, 'REFUNDED')
  assert.equal(await bal('CLIENT', x.client_id), 0)
  await fails('owner', 'POST', '/sales', sale({ category: 'REFUND', agent_refund: 100, client_refund: 90, cash: 95 }), 400, /more than the passenger refund/)
})

test('voiding a ticket undoes it and moves the money to the void charge', async () => {
  const s = await ok('owner', 'POST', '/sales', sale({ sell: 800, cost: 700, cash: 800, mobile: '0588', passenger_name: 'VOID/PAX' }))
  const x = (await ok('owner', 'GET', `/sales/${s.id}`)).sale, sold = await headSum('TICKET_SALES')
  const v = await ok('owner', 'POST', '/sales', sale({ category: 'VOID', ticket_no: x.ticket_no, passenger_name: 'VOID/PAX', mobile: '0588', sell: 50, cost: 20, void_original: true }))
  assert.equal((await ok('owner', 'GET', `/sales/${s.id}`)).sale.pay_status, 'VOIDED')
  assert.equal((await ok('owner', 'GET', `/sales/${v.id}`)).sale.pay_status, 'PAID')
  assert.equal(await headSum('TICKET_SALES'), sold - 800)
  assert.equal(await bal('CLIENT', x.client_id), -750) // still to be given back
  assert.equal((await ok('owner', 'GET', `/clients/${x.client_id}`)).totals.credit, 750)
})

test('edit re-posts, delete removes everything', async () => {
  const s = await ok('owner', 'POST', '/sales', sale({ sell: 500, cost: 450, cash: 200, mobile: '0599', passenger_name: 'EDIT/PAX' }))
  const x = (await ok('owner', 'GET', `/sales/${s.id}`)).sale, v0 = await bal('VENDOR', vendor), c0 = await bal('ACCOUNT', cash1)
  await fails('owner', 'PUT', `/sales/${s.id}`, sale({ ...x, sell: 150 }), 400, /already settled/)
  await ok('owner', 'PUT', `/sales/${s.id}`, sale({ ...x, sell: 550, cost: 400 }))
  assert.equal(await bal('VENDOR', vendor), v0 + 50)
  assert.equal(await bal('CLIENT', x.client_id), 350)
  await ok('owner', 'DELETE', `/sales/${s.id}`)
  assert.equal(await bal('VENDOR', vendor), v0 + 450)
  assert.equal(await bal('CLIENT', x.client_id), 0)
  assert.equal(await bal('ACCOUNT', cash1), c0 - 200)
  await fails('owner', 'GET', `/sales/${s.id}`, undefined, 404)
})

test('group entry shares one payment over the passengers', async () => {
  const g = await ok('owner', 'POST', '/sales/bulk', { ...sale({ client_name: 'Group Leader', mobile: '0600', pnr: 'GRP001', cash: 1500 }), passengers: [{ passenger_name: 'A/ONE', ticket_no: '997-1111111111', sell: 1000, cost: 900 }, { passenger_name: 'B/TWO', ticket_no: '997-2222222222', sell: 1000, cost: 900 }] })
  const s = await ok('owner', 'GET', `/sales/${g.sales[1].id}`)
  assert.deepEqual([s.group.length, s.group[0].due, s.sale.due, s.sale.customer_type], [2, 0, 500, 'WALK_IN'])
})

test('cashbook entries, transfers and the day sheet agree with the ledger', async () => {
  const L = await ok('owner', 'GET', '/lookups'), rent = L.heads.find((h: any) => h.name === 'Office Rent').id, umrah = L.heads.find((h: any) => h.system_key === 'UMRAH_SALES').id
  const e = await ok('owner', 'POST', '/cashbook', { type: 'EXPENSE', date: D, head_id: rent, method: 'CASH', account_id: cash1, amount: 120, particulars: 'December rent' })
  await ok('owner', 'POST', '/cashbook', { type: 'DIRECT_SALE', date: D, head_id: umrah, method: 'BANK', account_id: bank1, amount: 900 })
  await ok('owner', 'POST', '/cashbook', { type: 'AGENT_PAYMENT', date: D, vendor_id: vendor, method: 'BANK', account_id: bank1, amount: 1000 })
  const c0 = await bal('ACCOUNT', cash1), b0 = await bal('ACCOUNT', bank1)
  await ok('owner', 'POST', '/transfers', { date: D, account_id: cash1, to_account_id: bank1, amount: 300, charge: 5 })
  assert.equal(await bal('ACCOUNT', cash1), c0 - 305)
  assert.equal(await bal('ACCOUNT', bank1), b0 + 300)
  await fails('owner', 'POST', '/cashbook', { type: 'EXPENSE', date: D, head_id: umrah, method: 'CASH', account_id: cash1, amount: 1, particulars: 'x' }, 400, /expense/)
  await fails('owner', 'POST', '/transfers', { date: D, account_id: cash1, to_account_id: cash1, amount: 1 }, 400, /different/)
  const day = await ok('owner', 'GET', `/cashbook/day?from=${D}&to=${D}`)
  assert.equal(day.close_cash, await bal('ACCOUNT', cash1))
  assert.equal(day.close_bank, await bal('ACCOUNT', bank1))
  const S = (l: any[], k: string) => l.reduce((n, i) => n + i[k], 0)
  // opening bank balance was posted today, so it shows on the left side of the sheet too
  assert.equal(Math.round((day.open_cash + S(day.sheet.left, 'cash') - S(day.sheet.right, 'cash')) * 100), Math.round(day.close_cash * 100))
  assert.equal(Math.round((day.open_bank + S(day.sheet.left, 'bank') - S(day.sheet.right, 'bank')) * 100), Math.round(day.close_bank * 100))
  const all = await ok('owner', 'GET', `/cashbook?tab=all&from=${D}&to=${D}&size=500`)
  assert.equal(all.rows.length, all.total)
  assert.equal((await ok('owner', 'GET', '/cashbook?tab=expense')).total, 1)
  await ok('owner', 'DELETE', `/cashbook/entries/${e.id}`)
  assert.equal((await ok('owner', 'GET', '/cashbook?tab=expense')).total, 0)
})

test('each branch\'s cash is what is in its own drawer', async () => {
  await fails('owner', 'POST', '/sales', sale({ cash: 100, cash_account_id: cash2 }), 400, /same branch/)
  const day = async (b: number) => ok('owner', 'GET', `/cashbook/day?from=${D}&to=${D}&branch=${b}`)
  const a0 = await day(1), b0 = await day(branch2)
  await ok('owner', 'POST', '/transfers', { date: D, account_id: cash1, to_account_id: cash2, amount: 40 })
  const a1 = await day(1), b1 = await day(branch2)
  assert.deepEqual([a1.close_cash - a0.close_cash, b1.close_cash - b0.close_cash], [-40, 40])
  assert.equal(a1.close_cash, await bal('ACCOUNT', cash1))
  assert.equal(b1.close_cash, await bal('ACCOUNT', cash2))
  assert.equal(a1.outflow, a0.outflow) // a transfer is not an expense
})

test('bill adjustment, ADM and ACM', async () => {
  const c = (await ok('owner', 'POST', '/clients', { name: 'Adjust Co', mobile: '0700' })).id
  const s = await ok('owner', 'POST', '/sales', sale({ customer_type: 'REGULAR', client_id: c, sell: 1000, cost: 900 }))
  const a = await ok('owner', 'POST', '/adjustments', { entity: 'CLIENT', client_id: c, direction: 'DECREASE', amount: 50, date: D, note: 'discount' })
  assert.equal((await ok('owner', 'GET', `/sales/${s.id}`)).sale.due, 950)
  assert.equal(await bal('CLIENT', c), 950)
  await ok('owner', 'DELETE', `/adjustments/${a.id}`)
  assert.equal(await bal('CLIENT', c), 1000)
  const v0 = await bal('VENDOR', vendor)
  const m = await ok('owner', 'POST', '/memos', { kind: 'ADM', memo_no: 'ADM1', date: D, vendor_id: vendor, amount: 75 })
  assert.equal(await bal('VENDOR', vendor), v0 - 75)
  await ok('owner', 'POST', `/memos/${m.id}/status`, { status: 'DISPUTED' })
  assert.equal(await bal('VENDOR', vendor), v0)
  await ok('owner', 'POST', '/memos', { kind: 'ACM', memo_no: 'ACM1', date: D, vendor_id: vendor, amount: 40 })
  assert.equal(await bal('VENDOR', vendor), v0 + 40)
})

test('credit limit', async () => {
  const c = (await ok('owner', 'POST', '/clients', { name: 'Limit Co', mobile: '0701', credit_limit: 1500 })).id
  await ok('owner', 'POST', '/sales', sale({ customer_type: 'REGULAR', client_id: c }))
  await fails('owner', 'POST', '/sales', sale({ customer_type: 'REGULAR', client_id: c }), 400, /credit limit/)
  await ok('owner', 'POST', '/sales', sale({ customer_type: 'REGULAR', client_id: c, cash: 600 }))
})

test('profit and loss equals the sales list and the ledger', async () => {
  const p = await ok('owner', 'GET', `/reports/overall?from=${D}&to=${D}`)
  const l = await one(pool, `select sum(case when h.kind in ('INCOME','COST','EXPENSE') then l.credit-l.debit else 0 end) n from v_ledger l join heads h on h.id=l.entity_id where l.entity='HEAD'`)
  assert.equal(p.net.total, l!.n)
  const s = await ok('owner', 'GET', '/sales?size=500')
  const sold = p.groups[0].income.filter((i: any) => /Sales$/.test(i.name)).reduce((n: number, i: any) => n + i.total, 0)
  assert.equal(sold, s.summary.sales)
  assert.equal(s.rows.length, s.total)
  // every journal balances, and so does the whole book
  assert.equal((await one(pool, 'select sum(debit-credit) n from v_ledger'))!.n, 0)
  for (const u of ['/dashboard', '/cashbook/breakdown', '/reports/sales-statement?by=airline', '/reports/ledger?entity=VENDOR&entity_id=' + vendor, `/reports/client-statement?client=${client}`, '/due', '/due?tab=staff', '/due?tab=tickets', '/due?tab=collected', '/verification', '/notifications', '/search?q=TEST', '/adjustments', '/transfers', '/memos?kind=ACM', '/admin/audit', '/admin/users', '/admin/roles', '/admin/heads', '/admin/currencies', '/admin/airlines', '/admin/services', '/admin/client-categories', '/plv/report', '/plv/tickets', '/plv/branches', '/plv/schemes', '/plv/receipts', '/recon', '/gds', `/unsettled/${client}`, `/clients/${client}/sales`, `/clients/${client}/receipts`, `/clients/${client}/passports`, `/clients/${client}/followups`, `/clients/${client}/quotations`]) await ok('owner', 'GET', u)
  const st = await ok('owner', 'GET', `/reports/client-statement?client=${client}`)
  assert.equal(st.closing, await bal('CLIENT', client))
  const due = await ok('owner', 'GET', '/due')
  assert.equal(due.summary.due, (await one(pool, 'select sum(due) n from v_sales'))!.n)
})

test('PLV is earned on the base fare when it is known', async () => {
  const before = (await ok('owner', 'GET', '/plv/report')).rows.length
  assert.equal(before, 0)
  const kl = (await ok('owner', 'GET', '/lookups')).airlines.find((a: any) => a.code === 'KL').id
  const p = await ok('owner', 'POST', '/plv/schemes', { airline_id: kl, title: 'KL 4%', pct: 4, start_date: D, end_date: D })
  await ok('owner', 'POST', '/sales', sale({ airline_id: kl, sell: 1100, cost: 1000, base_fare: 800 }))
  await ok('owner', 'POST', '/sales', sale({ airline_id: kl, sell: 1100, cost: 1000 }))
  const r = (await ok('owner', 'GET', '/plv/report')).rows[0]
  assert.deepEqual([r.tickets, r.purchase, r.expected, r.net_cost, r.received], [2, 2000, 72, 1928, 0])
  await ok('owner', 'POST', '/plv/receipts', { scheme_id: p.id, date: D, account_id: bank1, amount: 72 })
  assert.equal((await ok('owner', 'GET', '/plv/report')).rows[0].received, 72)
})

test('a branch user sees and touches only their own branch and permissions', async () => {
  const roles = (await ok('owner', 'GET', '/admin/roles')).rows, role = (n: string) => roles.find((r: any) => r.name === n).id
  const u = { name: 'Jed Staff', username: 'jed', role_id: role('Ticketing & Cashbook'), branch_id: branch2, password: PW }
  await ok('owner', 'POST', '/admin/users', u)
  await ok('jed', 'POST', '/login', { username: 'JED', password: PW })
  await fails('jed', 'GET', '/sales', undefined, 403, /new password/)
  await ok('jed', 'POST', '/me/password', { current: PW, next: 'another long password' })
  assert.equal((await ok('jed', 'GET', '/sales?branch=1')).total, 0)
  assert.equal((await ok('jed', 'GET', '/clients')).total, 0)
  await fails('jed', 'GET', `/sales/${t1.id}`, undefined, 404)
  await fails('jed', 'GET', `/clients/${client}`, undefined, 404)
  await fails('jed', 'PUT', `/sales/${t1.id}`, sale(), 404)
  await fails('jed', 'DELETE', `/sales/${t1.id}`, undefined, 403)
  for (const [m, url] of [['GET', '/admin/users'], ['GET', '/admin/audit'], ['POST', '/adjustments'], ['PUT', '/admin/settings/company'], ['POST', '/admin/vendors'], ['POST', '/verification'], ['POST', '/plv/schemes']]) await fails('jed', m, url, m === 'GET' ? undefined : {}, 403)
  await fails('jed', 'POST', '/sales', sale({ cash: 100, cash_account_id: cash1 }), 403, /another branch/)
  await fails('jed', 'POST', '/sales', sale({ customer_type: 'REGULAR', client_id: client }), 400, /client/)
  await fails('jed', 'POST', '/due/collect', { date: D, client_id: client, method: 'CASH', account_id: cash2, amount: 5 }, 404)
  const s = await ok('jed', 'POST', '/sales', sale({ cash: 1000, cash_account_id: cash2, branch_id: 1 }))
  assert.equal((await ok('owner', 'GET', `/sales/${s.id}`)).sale.branch_id, branch2)
  assert.equal((await ok('jed', 'GET', '/dashboard')).sales.tickets, 1)
  assert.equal((await ok('jed', 'GET', '/lookups')).accounts.length, 1)
  // switched off means signed out at once
  const id = (await ok('owner', 'GET', '/admin/users')).rows.find((x: any) => x.username === 'jed').id
  await ok('owner', 'PUT', `/admin/users/${id}`, { ...u, password: '', is_active: false })
  await fails('jed', 'GET', '/me', undefined, 401)
  await fails('jed', 'POST', '/login', { username: 'jed', password: 'another long password' }, 401)
})

test('requests from another site and unknown file types are refused', async () => {
  assert.equal((await call('owner', 'POST', '/clients', { name: 'x', mobile: '1' }, { origin: 'https://evil.example' })).status, 403)
  assert.equal((await upload('owner', '/files', 'x.pdf', '<html><script>alert(1)</script>')).status, 400)
  const f = await upload('owner', '/files', 'slip.pdf', '%PDF-1.4 test')
  assert.equal(f.status, 200)
  const s = await ok('owner', 'POST', '/sales', sale({ files: [f.body.id] }))
  assert.equal((await ok('owner', 'GET', `/sales/${s.id}`)).files.length, 1)
  assert.equal((await call('owner', 'GET', `/files/${f.body.id}`)).status, 200)
})

const AIR = `AIR-BLK207;7A;;247;0500023534;1A1336371;001001
AMD 0501315123;1/1;
MUC1A 5FVPXL005;0101;RUHXX2409;71210100
A-BIMAN BANGLADESH;BG 9970
D-261220;261220;261220
H-001;002OMED;MADINAH          ;DAC;DHAKA            ;BG    0338 H H 03JAN0220 1200 03JAN;OK02;HK02;M ;0;77W;;;30K
K-FSAR1200.00    ;;;;;;;;;;;;SAR1450.50     ;;;
I-001;01RAHMAN/ABDUR MR;;APMED
T-K997-2404545452
I-002;02RAHMAN/AYESHA MRS;;APMED
T-K997-2404545453
ENDX`
test('Amadeus AIR file fills the queue, and confirming a ticket converts it once', async () => {
  const r = await upload('owner', '/gds/import', 'a.air', AIR)
  assert.deepEqual(r.body, { found: 2, added: 2 })
  assert.deepEqual((await upload('owner', '/gds/import', 'a.air', AIR)).body, { found: 2, added: 0 })
  const q = await ok('owner', 'GET', '/gds?status=PENDING')
  const g = q.rows.find((x: any) => x.ticket_no === '997-2404545452')
  assert.deepEqual([g.pnr, g.passenger, g.airline_code, g.route, g.issue_date, g.flight_date, g.base_fare, g.total, g.currency], ['5FVPXL', 'RAHMAN/ABDUR MR', 'BG', 'MED-DAC', '2026-12-20', '2027-01-03', 1200, 1450.5, 'SAR'])
  await ok('owner', 'POST', '/sales', sale({ ticket_no: g.ticket_no, gds_item_id: g.id, cost: g.total, sell: 1600 }))
  await fails('owner', 'POST', '/sales', sale({ gds_item_id: g.id }), 400, /already confirmed/)
  assert.equal((await upload('owner', '/gds/import', 'x.txt', 'hello')).status, 400)
})

test('bank statement matching and automatic verification', async () => {
  const s = await ok('owner', 'POST', '/sales', sale({ sell: 777.5, cost: 700, bank: 777.5, trx_no: 'FT998877' }))
  const csv = `Al Bank statement\nDate,Description,Reference,Debit,Credit,Balance\n${D},Transfer FT998877,,,777.50,"5,777.50"\n${D},Unknown deposit,ZZ1,,123.45,"5,900.95"\n`
  const p = await upload('owner', '/recon', 'st.csv', csv, { kind: 'BANK', account_id: String(bank1), preview: '1' })
  assert.equal(p.status, 200, JSON.stringify(p.body))
  assert.equal((await ok('owner', 'GET', '/recon')).total, 0)
  const r = (await upload('owner', '/recon', 'st.csv', csv, { kind: 'BANK', account_id: String(bank1), auto_verify: '1' })).body
  assert.deepEqual([r.summary.MATCHED, r.summary.ONLY_IN_FILE, r.verified, r.file_closing], [1, 1, 1, 5900.95])
  assert.ok(r.summary.ONLY_IN_SOFTWARE > 0)
  assert.equal((await ok('owner', 'GET', `/sales/${s.id}`)).receipts[0].verify_status, 'VERIFIED')
  assert.equal((await ok('owner', 'GET', `/recon/${r.id}`)).items.length, r.items.length)
})

test('portal statement: vendor recognised, wrong amount and missing ticket shown', async () => {
  const mk = async (t: string, cost: number) => ok('owner', 'POST', '/sales', sale({ ticket_no: t, cost, sell: cost + 50 }))
  await mk('9973000000001', 500); await mk('997-3000000002', 600)
  const csv = `Date;Ticket No;Passenger;Type;Amount\n${D};997-3000000001;A;Issue;500\n${D};3000000002;B;Issue;610\n${D};997-3000000009;C;Issue;300\n`
  const r = (await upload('owner', '/recon', 'p.csv', csv, { kind: 'VENDOR' })).body
  assert.equal(r.vendor_name, 'B2B Portal')
  assert.equal(r.items.find((i: any) => i.reference === '997-3000000001').status, 'MATCHED')
  assert.deepEqual([r.items.find((i: any) => i.reference === '3000000002').status, r.items.find((i: any) => i.reference === '3000000002').diff], ['AMOUNT_DIFF', 10])
  assert.equal(r.items.find((i: any) => i.reference === '997-3000000009').status, 'ONLY_IN_FILE')
})

test('BSP bill lines', async () => {
  const { bspRows } = await import('../src/server/routes/recon.ts')
  const r = bspRows('*** ISSUES\n997 TKTT 2404545452 20DEC26 FFVV 1,200.00 250.50 1,450.50\n*** REFUNDS\n065 RFND 1234567890 21DEC26 800.00 700.00-\nTOTAL 750.50')
  assert.deepEqual(r.map(x => [x.ref, x.date, x.amount]), [['997-2404545452', '2026-12-20', 1450.5], ['065-1234567890', '2026-12-21', -700]])
})

test('due tickets from Excel', async () => {
  const p = await upload('owner', '/sales-import/preview', 'i.csv', `Date,Ticket No,PNR,Passenger Name,Airline,Vendor,Route,Selling Price,Cost\n${D},997-7000000001,QQQ111,IMP/ONE,BG,B2B Portal,MED-DAC,900,800\n${D},,QQQ112,IMP/TWO,BG,,MED-DAC,900,800\n`)
  assert.equal(p.status, 200, JSON.stringify(p.body))
  assert.deepEqual([p.body.rows.length, p.body.rows[0].problem, p.body.rows[0].vendor_id, /ticket/.test(p.body.rows[1].problem)], [2, '', vendor, true])
  const n = await bal('CLIENT', client)
  assert.equal((await ok('owner', 'POST', '/sales-import', { client_id: client, vendor_id: vendor, sale_date: D, rows: [p.body.rows[0]] })).count, 1)
  assert.equal(await bal('CLIENT', client), n + 900)
})

test('xlsx export', async () => {
  const r = await app.inject({ method: 'POST', url: '/api/export/xlsx', headers: { cookie: jar.owner }, payload: { title: 'Sales / Dec', columns: [{ title: 'Name' }, { title: 'Amount', num: true }], rows: [['=1+1', 12.5], ['x', null]] } })
  assert.equal(r.statusCode, 200, r.body.slice(0, 200))
  const { readSheet } = await import('../src/server/sheets.ts')
  assert.deepEqual(await readSheet(r.rawPayload, 'a.xlsx'), [['Name', 'Amount'], ['=1+1', 12.5], ['x', null]])
})

// ---------- second part: corrections, more file kinds, targets, messages ----------
test('correcting a cashbook entry and a receipt keeps the number and the ledger in balance', async () => {
  const head = (await ok('owner', 'GET', '/lookups')).heads.find((h: any) => h.name === 'Electricity').id
  const before = await bal('ACCOUNT', bank1), cashBefore = await bal('ACCOUNT', cash1)
  const e = await ok('owner', 'POST', '/cashbook', { type: 'EXPENSE', date: D, head_id: head, method: 'CASH', account_id: cash1, amount: 80, particulars: 'Bill' })
  assert.equal(await bal('ACCOUNT', cash1), cashBefore - 80)
  await ok('owner', 'PUT', `/cashbook/entries/${e.id}`, { type: 'EXPENSE', date: D, head_id: head, method: 'BANK', account_id: bank1, amount: 95.5, particulars: 'Bill, corrected' })
  assert.equal(await bal('ACCOUNT', cash1), cashBefore)
  assert.equal(await bal('ACCOUNT', bank1), before - 95.5)
  const row = await ok('owner', 'GET', `/cashbook/entries/${e.id}`)
  assert.equal(row.voucher_no, e.voucher_no)
  await fails('owner', 'PUT', `/cashbook/entries/${e.id}`, { type: 'BANK_DEPOSIT', date: D, account_id: cash1, to_account_id: bank1, amount: 5 }, 400, /cannot become/)
  assert.equal((await rows(pool, 'select 1 from journals where voucher_no=$1 and voided_at is null', [e.voucher_no])).length, 1)
  await ok('owner', 'DELETE', `/cashbook/entries/${e.id}`)
  assert.equal(await bal('ACCOUNT', bank1), before)

  const c = (await ok('owner', 'POST', '/clients', { name: 'Edit Co', mobile: '0577' })).id
  const a = await ok('owner', 'POST', '/sales', sale({ customer_type: 'REGULAR', client_id: c, sell: 500, cost: 400 }))
  const b = await ok('owner', 'POST', '/sales', sale({ customer_type: 'REGULAR', client_id: c, sell: 300, cost: 200 }))
  const r = await ok('owner', 'POST', '/due/collect', { date: D, client_id: c, method: 'CASH', account_id: cash1, amount: 600 })
  const due = async (id: number) => (await one(pool, 'select due from v_sales where id=$1', [id]))!.due
  assert.deepEqual([await due(a.id), await due(b.id)], [0, 200])
  await ok('owner', 'POST', '/verification', { ids: [r.receipt_id], status: 'VERIFIED' })
  await ok('owner', 'PUT', `/cashbook/receipts/${r.receipt_id}`, { date: D, method: 'CASH', account_id: cash1, amount: 450, trx_no: '', note: 'counted again' })
  assert.deepEqual([await due(a.id), await due(b.id)], [50, 300])
  assert.equal(await bal('CLIENT', c), 350)
  const slip = await ok('owner', 'GET', `/receipts/${r.receipt_id}`)
  assert.equal(slip.receipt.verify_status, 'PENDING')
  assert.equal(slip.receipt.receipt_no, r.voucher_no)
  assert.equal(slip.on.length, 1)
  assert.equal(slip.receipt.client_balance, 350)
  await ok('owner', 'PUT', `/cashbook/receipts/${r.receipt_id}`, { date: D, method: 'BANK', account_id: bank1, amount: 900, trx_no: 'FT1', note: '' })
  assert.deepEqual([await due(a.id), await due(b.id)], [0, 0])
  assert.equal(await bal('CLIENT', c), -100)
  assert.equal((await ok('owner', 'GET', `/clients/${c}`)).totals.credit, 100)
})

const at = (parts: [number, string][], len = 0) => { let s = ''; for (const [pos, t] of parts) s = s.padEnd(pos - 1).slice(0, pos - 1) + t; return s.padEnd(len) }
const [Y, , DD] = [new Date().getUTCFullYear(), 0, 0], MMM = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
void DD
test('Sabre interface record: tickets, flight dates, EMD, refund and void', async () => {
  const { parseIur, parseAir } = await import('../src/server/routes/gds.ts')
  const iur = [
    at([[1, 'AA10DEC0930'], [12, 'M0'], [14, '1'], [15, '25'], [54, 'QWERTY'], [142, '05JAN'], [147, 'MED'], [167, 'DAC']], 230),
    at([[1, 'M101'], [5, 'RAHMAN/ABDUR MR']], 136), at([[1, 'M102'], [5, 'RAHMAN/SALMA MRS']], 136),
    at([[1, 'M201'], [5, 'ADT'], [35, 'SAR'], [38, ' 1000.00'], [77, 'SAR'], [80, ' 1250.50'], [232, 'BG'], [234, '1234567890']], 244),
    at([[1, 'M202'], [5, 'ADT'], [35, 'USD'], [38, '  300.00'], [77, 'SAR'], [80, ' 1300.00'], [232, 'BG'], [234, '1234567891']], 244),
    at([[1, 'M301'], [5, '1'], [10, '05JAN'], [15, 'AIR'], [19, 'MED'], [39, 'DAC'], [59, 'BG'], [61, '0138'], [66, 'Y']], 80),
    at([[1, 'M302'], [5, '1'], [10, '20FEB'], [15, 'AIR'], [19, 'DAC'], [39, 'MED'], [59, 'BG'], [61, '0137'], [66, 'Y']], 80),
    'M50101 BG#1234567890/   0.00/SAR 1000.00/ 250.50/ONE/CA 1.1RAHMAN ABDUR MR/1/F/E',
    'M50202 BG#1234567891/   0.00/SAR 1125.00/ 175.00/ONE/CA 2.1RAHMAN SALMA MRS/1/F/E-@BG9974444444444/1/01JAN26MED',
    'M50301 BG#9991112223/   0.00/SAR 90.00/ 10.00/ONE/CA 1.1RAHMAN ABDUR MR/1/F/EMD',
  ].join('\r')
  const t = parseIur(iur, '2026-12-28')
  assert.equal(t.length, 3)
  assert.deepEqual({ ...t[0] }, { source: 'SABRE_IUR', issue_date: '2026-12-10', doc_type: 'TICKET', pnr: 'QWERTY', ticket_no: '1234567890', passenger: 'RAHMAN/ABDUR MR', airline_code: 'BG', route: 'MED-DAC-MED', flight_date: '2027-01-05', return_date: '2027-02-20', base_fare: 1000, total: 1250.5, currency: 'SAR' })
  assert.deepEqual([t[1].doc_type, t[1].total, t[1].base_fare, t[1].passenger], ['REISSUE', 1300, 0, 'RAHMAN/SALMA MRS'])
  assert.deepEqual([t[2].doc_type, t[2].ticket_no, t[2].total], ['EMD', '9991112223', 100])
  const v = parseIur(at([[1, 'AA11DEC1000'], [12, 'M0'], [14, '5'], [15, '25'], [27, '9971234567890'], [41, '01'], [43, 'QWERTY']], 67), '2026-12-28')
  assert.deepEqual([v[0].doc_type, v[0].ticket_no, v[0].pnr, v[0].issue_date], ['VOID', '997-1234567890', 'QWERTY', '2026-12-11'])
  const rf = parseIur([at([[1, 'AA12DEC1000'], [12, 'M0'], [14, '2'], [15, '25'], [54, 'QWERTY']], 230), at([[1, 'M101'], [5, 'RAHMAN/ABDUR MR']], 136), 'M50101RBG#1234567890/   0.00/SAR 800.00/ 50.00/ONE/CA 1.1RAHMAN ABDUR MR/F'].join('\r\n'), '2026-12-28')
  assert.deepEqual([rf[0].doc_type, rf[0].total], ['REFUND', 850])

  // through the queue the airline's three digits are added, and the ticket can be sold from another branch by an all-branch user
  const up = await upload('owner', '/gds/import', 'SABRE.PNR', iur)
  assert.deepEqual([up.status, up.body.added], [200, 3])
  const q = (await ok('owner', 'GET', '/gds?status=PENDING&search=QWERTY')).rows
  assert.ok(q.some((g: any) => g.ticket_no === '997-1234567890'))
  const g = q.find((x: any) => x.ticket_no === '997-1234567890')
  await ok('owner', 'POST', '/sales', sale({ branch_id: branch2, cash_account_id: cash2, ticket_no: g.ticket_no, gds_item_id: g.id, passenger_name: g.passenger, cost: g.total, sell: 1400 }))
  await fails('owner', 'POST', '/sales', sale({ ticket_no: '997-5550000001', gds_item_id: g.id }), 400, /already confirmed/)

  // Amadeus: net fare before published fare, refunds from their own line, exchanges as reissues
  const air = (x: string[]) => parseAir(['AIR-BLK207;7A;;1;1', 'AMD 1;1/1;', 'MUC1A ABC123;0101;', 'A-BIMAN;BG 9972', 'D-261210;261210;261210', 'H-001;002OMED;MADINAH;DAC;DHAKA;BG 0138 Y Y 05JAN0100 0900 05JAN;OK', ...x, 'I-001;01RAHMAN/ABDUR MR;;', 'T-K997-1234500001', 'ENDX'].join('\n'))
  assert.equal(air(['KN-FSAR900.00;;;;SAR1100.00;', 'K-FSAR1000.00;;;;SAR1250.00;'])[0].total, 1100)
  const back = air(['RFDF;10DEC26;I;SAR1000.00;0.00;1000.00;;;;;;150.00;850.00'])[0]
  assert.deepEqual([back.doc_type, back.total, back.currency], ['REFUND', 850, 'SAR'])
  assert.equal(air(['K-FSAR1000.00;;;;SAR1250.00;', 'FO997-1234500000MED01DEC26'])[0].doc_type, 'REISSUE')
})

test('statements in old Excel and web-page form are read', async () => {
  const { readSheet } = await import('../src/server/sheets.ts')
  const old = await readSheet(fs.readFileSync(new URL('./bank-statement.xls', import.meta.url)), 'bank-statement.xls')
  assert.deepEqual(old[1].map(v => (v instanceof Date ? v.toISOString().slice(0, 10) : v)), ['2026-12-05', 'Transfer from customer', 'FT900001', null, 1250.75, 2250.75])
  const page = await readSheet(Buffer.from('<html><body><table><tr><td>Date</td><td>Ref</td><td>Credit</td></tr><tr><td>05/12/2026</td><td>FT&amp;1</td><td>1,250.75</td></tr></table>'), 'statement.xls')
  assert.deepEqual(page, [['Date', 'Ref', 'Credit'], ['05/12/2026', 'FT&1', '1,250.75']])
  await assert.rejects(readSheet(Buffer.from('d0cf11e0a1b11ae1', 'hex'), 'broken.xls'), /could not be read/)
})

test('food service, sales targets, aging and staff ledgers', async () => {
  const l = await ok('owner', 'GET', '/lookups'), food = l.services.find((x: any) => x.name === 'Lunch')
  await ok('owner', 'PUT', `/admin/services/${food.id}`, { name: 'Lunch', grp: 'FOOD', default_sell: 20, default_cost: 12, is_active: true })
  assert.equal((await ok('owner', 'GET', '/admin/services?grp=FOOD')).rows.length, 4)
  const t = await ok('owner', 'POST', '/targets', { title: 'Month', scope: 'BRANCH', branch_id: branch2, metric: 'PROFIT', amount: 1000, start_date: D, end_date: D })
  const reach = async () => (await ok('owner', 'GET', '/targets')).rows.find((x: any) => x.id === t.id).reached
  const was = await reach()
  await ok('owner', 'POST', '/sales', { category: 'SERVICE', sale_date: D, branch_id: branch2, service_id: food.id, vendor_id: vendor, customer_type: 'WALK_IN', passenger_name: 'Group', mobile: '0599', sell: 400, cost: 240 })
  assert.equal(await reach(), was + 160)
  assert.equal((await ok('owner', 'GET', '/reports/overall')).groups.find((g: any) => g.key === 'FOOD').profit.total, 160)
  await fails('owner', 'POST', '/targets', { title: 'x', scope: 'STAFF', metric: 'SALES', amount: 5, start_date: D, end_date: D }, 400, /staff/)
  const ag = await ok('owner', 'GET', '/due?tab=aging&open=1')
  assert.equal(Math.round(ag.rows.reduce((s: number, r: any) => s + r.d7 + r.d15 + r.d30 + r.d60 + r.d61, 0) * 100), Math.round(ag.summary.due * 100))
  const staff = (await ok('owner', 'POST', '/admin/vendors', { name: 'Kamal, staff', kind: 'STAFF' })).id
  await ok('owner', 'POST', '/cashbook', { type: 'AGENT_PAYMENT', date: D, vendor_id: staff, method: 'CASH', account_id: cash1, amount: 50, particulars: 'Advance' })
  assert.equal(await bal('VENDOR', staff), 50)
})

test('quotations and passports can be changed; a sold quotation is closed', async () => {
  const q = await ok('owner', 'POST', `/clients/${client}/quotations`, { quote_date: D, title: 'Umrah', items: [{ name: 'Package', qty: 2, price: 1500 }] })
  await ok('owner', 'PUT', `/quotations/${q.id}`, { quote_date: D, title: 'Umrah', items: [{ name: 'Package', qty: 3, price: 1500 }] })
  assert.equal((await ok('owner', 'GET', `/quotations/${q.id}`)).quote.total, 4500)
  const umrah = (await ok('owner', 'GET', '/lookups')).services.find((x: any) => x.name === 'Umrah Package').id
  const s = await ok('owner', 'POST', '/sales', { category: 'SERVICE', sale_date: D, service_id: umrah, vendor_id: vendor, customer_type: 'REGULAR', client_id: client, passenger_name: 'Regular Co', mobile: '0555', sell: 4500, cost: 4000 })
  await ok('owner', 'POST', `/quotations/${q.id}/status`, { status: 'Accepted', sale_id: s.id })
  await fails('owner', 'PUT', `/quotations/${q.id}`, { quote_date: D, title: 'x', items: [{ name: 'y', qty: 1, price: 1 }] }, 400, /already sold/)
  const p = await ok('owner', 'POST', `/clients/${client}/passports`, { holder_name: 'A', passport_no: 'EA1', expiry_date: `${Y + 1}-01-01` })
  await ok('owner', 'PUT', `/client-passports/${p.id}`, { holder_name: 'A B', passport_no: 'EA1234567' })
  assert.equal((await ok('owner', 'GET', `/clients/${client}/passports`)).rows[0].passport_no, 'EA1234567')
  await fails('jed', 'GET', `/quotations/${q.id}`, undefined, 401)
})

test('messages: secrets stay on the server, texts are filled, failures are retried and shown', async () => {
  const { flush, intlMobile, publicHost } = await import('../src/server/notify.ts')
  assert.deepEqual(['0551234567', '01712345678', '+966 55 123 4567', '0088017123', '123'].map(intlMobile), ['966551234567', '8801712345678', '966551234567', '', ''])
  for (const h of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.1.1', '::1']) await assert.rejects(publicHost(h), /public internet/)
  const base = { smtp_host: 'mail.example.com', smtp_port: 587, smtp_user: 'u', smtp_from: 'desk@example.com', smtp_password: 'top-secret-1', sms_url: 'https://sms.example.com/send?key={key}&to={to}&text={message}', sms_key: 'top-secret-2', sale_sms: true, receipt_email: true, sale_text: 'Hi {name}, {ticket} total {total}', receipt_text: 'Got {amount}, due {due}' }
  await fails('owner', 'PUT', '/admin/notify', { ...base, sms_url: 'http://sms.example.com/{to}' }, 400, /https/)
  await ok('owner', 'PUT', '/admin/notify', base)
  const seen = JSON.stringify([await ok('owner', 'GET', '/admin/notify'), await ok('owner', 'GET', '/me')])
  assert.ok(!/top-secret/.test(seen)); assert.ok(/"has_smtp_password":true/.test(seen)); assert.ok(!/sms\.example/.test(JSON.stringify(await ok('owner', 'GET', '/me'))))
  await pool.query(`delete from outbox`)
  await ok('owner', 'POST', '/sales', sale({ passenger_name: 'MSG/ONE MR', mobile: '0561112223', ticket_no: '997-7770000001', sell: 1500 }))
  await pool.query(`update clients set email='client@example.com' where id=$1`, [client])
  await ok('owner', 'POST', '/due/collect', { date: D, client_id: client, method: 'CASH', account_id: cash1, amount: 10 })
  const box = await rows(pool, 'select channel, recipient, body from outbox order by id')
  assert.deepEqual(box[0], { channel: 'SMS', recipient: '966561112223', body: 'Hi MSG/ONE MR, 997-7770000001 total 1,500.00' })
  assert.equal(box[1].recipient, 'client@example.com'); assert.match(box[1].body, /^Got 10\.00, due /)
  const got: string[] = []
  await flush({ SMS: async (_c, to) => { got.push(to) }, EMAIL: async () => { throw Object.assign(new Error('bad login top-secret-1'), { code: 'EAUTH' }) } })
  assert.deepEqual(got, ['966561112223'])
  const list = (await ok('owner', 'GET', '/admin/messages')).rows
  assert.deepEqual(list.map((m: any) => m.status), ['PENDING', 'SENT']); assert.match(list[0].error, /user name or password/); assert.ok(!/top-secret/.test(JSON.stringify(list)))
  await fails('nobody', 'GET', '/admin/messages', undefined, 401)
  await ok('owner', 'PUT', '/admin/notify', { ...base, sale_sms: false, receipt_email: false })
})

test('password reset link works once and ends old sessions', async () => {
  const { createHash } = await import('node:crypto')
  const role = (await ok('owner', 'GET', '/admin/roles')).rows.find((r: any) => r.name === 'Viewer').id
  const id = (await ok('owner', 'POST', '/admin/users', { name: 'Reset Me', username: 'resetme', email: 'reset@example.com', role_id: role, branch_id: branch2, password: PW })).id
  assert.deepEqual(await ok('x', 'POST', '/forgot', { username: 'no-such-user' }), { ok: true })
  await ok('rm', 'POST', '/login', { username: 'resetme', password: PW })
  const token = 'a-long-test-token-1234567890'
  await pool.query(`insert into password_resets (token_hash, user_id, expires_at) values ($1,$2, now() + interval '5 minutes')`, [createHash('sha256').update(token).digest('hex'), id])
  await fails('x', 'POST', '/reset', { token, password: 'short' }, 400, /10 characters/)
  await ok('x', 'POST', '/reset', { token, password: 'a brand new pass' })
  await fails('x', 'POST', '/reset', { token, password: 'another new pass' }, 400, /no longer valid/)
  await fails('rm', 'GET', '/me', undefined, 401)
  await ok('rm', 'POST', '/login', { username: 'resetme', password: 'a brand new pass' })
  await fails('rm', 'GET', '/admin/notify', undefined, 403)
})

test('login attempts are limited', async () => {
  let last = 0
  for (let i = 0; i < 12; i++) last = (await call('z', 'POST', '/login', { username: 'owner', password: 'nope-nope-nope' })).status
  assert.equal(last, 429)
})
void rows
