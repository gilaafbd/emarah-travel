import type { Db } from './db.ts'
import { DEFAULT_ROLES } from './permissions.ts'

// [name, kind, grp, system_key]
const HEADS: [string, string, string, string?][] = [
  ['Ticket Sales', 'INCOME', 'TICKET', 'TICKET_SALES'], ['Ticket Cost', 'COST', 'TICKET', 'TICKET_COST'],
  ['Reissue Sales', 'INCOME', 'TICKET', 'REISSUE_SALES'], ['Reissue Cost', 'COST', 'TICKET', 'REISSUE_COST'],
  ['Extra Baggage Sales', 'INCOME', 'TICKET', 'BAGGAGE_SALES'], ['Extra Baggage Cost', 'COST', 'TICKET', 'BAGGAGE_COST'],
  ['EMD Sales', 'INCOME', 'TICKET', 'EMD_SALES'], ['EMD Cost', 'COST', 'TICKET', 'EMD_COST'],
  ['Void Charge Sales', 'INCOME', 'TICKET', 'VOID_SALES'], ['Void Charge Cost', 'COST', 'TICKET', 'VOID_COST'],
  ['Refund Profit', 'INCOME', 'TICKET', 'REFUND_PROFIT'], ['PLV / Airline Incentive', 'INCOME', 'TICKET', 'PLV_INCOME'],
  ['Agency Credit Memo (ACM)', 'INCOME', 'TICKET', 'ACM_INCOME'], ['Agency Debit Memo (ADM)', 'COST', 'TICKET', 'ADM_COST'],
  ['General Service Sales', 'INCOME', 'GENERAL', 'GENERAL_SALES'], ['General Service Cost', 'COST', 'GENERAL', 'GENERAL_COST'],
  ['Cargo Sales', 'INCOME', 'CARGO', 'CARGO_SALES'], ['Cargo Agent Cost', 'COST', 'CARGO', 'CARGO_COST'],
  ['Cargo Packing & Handling', 'COST', 'CARGO'],
  ['Umrah Sales', 'INCOME', 'UMRAH', 'UMRAH_SALES'], ['Umrah Agent Cost', 'COST', 'UMRAH', 'UMRAH_COST'],
  ['Investor Service Sales', 'INCOME', 'INVESTOR', 'INVESTOR_SALES'], ['Investor Service Cost', 'COST', 'INVESTOR', 'INVESTOR_COST'],
  ['Hajj Package Sales', 'INCOME', 'UMRAH'], ['Hotel & Accommodation Sales', 'INCOME', 'GENERAL'],
  ['Visa Processing Sales', 'INCOME', 'GENERAL'], ['Other Income', 'INCOME', 'GENERAL'],
  ['Building Rent Collection', 'INCOME', 'BUILDING'], ['Building Expense', 'COST', 'BUILDING'],
  ['Staff Salaries', 'EXPENSE', 'OPERATING'], ['Staff Advance / Loan', 'EXPENSE', 'OPERATING'], ['Incentive', 'EXPENSE', 'OPERATING'],
  ['Sales Commission', 'EXPENSE', 'OPERATING'], ['Agent Commission', 'EXPENSE', 'OPERATING'],
  ['Office Rent', 'EXPENSE', 'OPERATING'], ['Staff House Rent', 'EXPENSE', 'OPERATING'], ['Office Supplies', 'EXPENSE', 'OPERATING'],
  ['Office Maintenance & Repair', 'EXPENSE', 'OPERATING'], ['Electricity', 'EXPENSE', 'OPERATING'], ['Water', 'EXPENSE', 'OPERATING'],
  ['Internet & Wi-Fi', 'EXPENSE', 'OPERATING'], ['Mobile Bill', 'EXPENSE', 'OPERATING'], ['Meals', 'EXPENSE', 'OPERATING'],
  ['Transport', 'EXPENSE', 'OPERATING'], ['Vehicle Expense', 'EXPENSE', 'OPERATING'], ['Courier', 'EXPENSE', 'OPERATING'],
  ['Marketing & Ads', 'EXPENSE', 'OPERATING'], ['Software & Subscriptions', 'EXPENSE', 'OPERATING'],
  ['Client Entertainment', 'EXPENSE', 'OPERATING'], ['Government Fees', 'EXPENSE', 'OPERATING'], ['Iqama & Work Permit', 'EXPENSE', 'OPERATING'],
  ['Medical', 'EXPENSE', 'OPERATING'], ['VAT & Tax', 'EXPENSE', 'OPERATING'], ['Penalties', 'EXPENSE', 'OPERATING'],
  ['Charity / Donation', 'EXPENSE', 'OPERATING'], ['Owner Drawings', 'EXPENSE', 'OPERATING'], ['Miscellaneous', 'EXPENSE', 'OPERATING'],
  ['Bank & Transfer Charges', 'EXPENSE', 'OPERATING', 'BANK_CHARGE'], ['Discount & Bill Adjustment', 'EXPENSE', 'OPERATING', 'ADJUSTMENT'],
  ['Opening Balance', 'EQUITY', 'SYSTEM', 'OPENING'], ['Capital / Investment', 'EQUITY', 'SYSTEM', 'CAPITAL'],
]
const AIRLINES = `BG|997|Biman Bangladesh Airlines;BS|779|US-Bangla Airlines;VQ|822|NOVOAIR;2A||Air Astra;SV|065|Saudia;XY|593|flynas;F3||flyadeal;RX|652|Riyadh Air;EK|176|Emirates;FZ|141|flydubai;EY|607|Etihad Airways;G9|514|Air Arabia;QR|157|Qatar Airways;KU|229|Kuwait Airways;J9||Jazeera Airways;GF|072|Gulf Air;WY|910|Oman Air;OV||SalamAir;6E|312|IndiGo;AI|098|Air India;IX||Air India Express;UL|603|SriLankan Airlines;PK|214|Pakistan International Airlines;PF||AirSial;TK|235|Turkish Airlines;MS|077|EgyptAir;ET|071|Ethiopian Airlines;TG|217|Thai Airways;MH|232|Malaysia Airlines;AK|807|AirAsia;SQ|618|Singapore Airlines;CX|160|Cathay Pacific;CZ|784|China Southern Airlines;MU|781|China Eastern Airlines;CA|999|Air China;BA|125|British Airways;LH|220|Lufthansa;AF|057|Air France;KL|074|KLM;AA|001|American Airlines;UA|016|United Airlines;DL|006|Delta Air Lines;AC|014|Air Canada;QF|081|Qantas`

export async function seed(c: Db) {
  for (const r of DEFAULT_ROLES)
    await c.query('insert into roles (name, permissions, all_branches, is_system) values ($1,$2,$3,$4)', [r.name, r.permissions, r.all_branches, r.is_system])
  let sort = 0
  for (const [name, kind, grp, key] of HEADS)
    await c.query('insert into heads (name, kind, grp, system_key, sort) values ($1,$2,$3,$4,$5)', [name, kind, grp, key ?? null, (sort += 10)])
  for (const a of AIRLINES.split(';')) {
    const [code, num, name] = a.split('|')
    await c.query('insert into airlines (code, numeric_code, name) values ($1,$2,$3)', [code, num, name])
  }
  for (const n of ['Walk-in Customer', 'Regular', 'Corporate', 'Sub-Agent', 'Umrah Group', 'Manpower', 'Hotel'])
    await c.query('insert into client_categories (name) values ($1)', [n])
  for (const [n, g] of [['Visa Processing', 'GENERAL'], ['Hotel Booking', 'GENERAL'], ['Transport', 'GENERAL'], ['Tour Package', 'GENERAL'],
    ['Airport Service', 'GENERAL'], ['Document & Attestation', 'GENERAL'], ['Other Service', 'GENERAL'], ['Cargo', 'CARGO'],
    ['Umrah Package', 'UMRAH'], ['Umrah Visa', 'UMRAH'], ['Hajj Package', 'UMRAH'], ['Investor Licence', 'INVESTOR'], ['Investor Residence', 'INVESTOR']])
    await c.query('insert into services (name, grp) values ($1,$2)', [n, g])
  // SAR and AED are pegged to the dollar; other rates are typed at entry until an admin sets them
  for (const [code, name, rate] of [['SAR', 'Saudi Riyal', 1], ['BDT', 'Bangladeshi Taka', null], ['USD', 'US Dollar', 3.75],
    ['AED', 'UAE Dirham', 1.0211], ['EUR', 'Euro', null], ['GBP', 'British Pound', null], ['INR', 'Indian Rupee', null], ['PKR', 'Pakistani Rupee', null]])
    await c.query('insert into currencies (code, name, rate) values ($1,$2,$3)', [code, name, rate])
}
