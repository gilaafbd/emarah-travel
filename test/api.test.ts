import assert from 'node:assert/strict'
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

test('login attempts are limited', async () => {
  let last = 0
  for (let i = 0; i < 12; i++) last = (await call('z', 'POST', '/login', { username: 'owner', password: 'nope-nope-nope' })).status
  assert.equal(last, 429)
})
void rows
