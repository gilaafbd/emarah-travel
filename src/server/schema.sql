-- Emarah Travel — core schema. All money is numeric(16,2) in the base currency.

create table settings (key text primary key, value jsonb not null);

create table branches (
  id serial primary key, name text not null unique, code text not null unique,
  address text not null default '', phone text not null default '', email text not null default '',
  is_active boolean not null default true, created_at timestamptz not null default now()
);

create table roles (
  id serial primary key, name text not null unique, permissions text[] not null default '{}',
  all_branches boolean not null default false, is_system boolean not null default false
);

create table users (
  id serial primary key, name text not null, username text not null, email text not null default '',
  phone text not null default '', password_hash text not null,
  role_id int not null references roles(id), branch_id int not null references branches(id),
  is_active boolean not null default true, must_change_password boolean not null default false,
  last_login_at timestamptz, created_at timestamptz not null default now()
);
create unique index users_username_uq on users (lower(username));

create table sessions (
  token_hash text primary key, user_id int not null references users(id) on delete cascade,
  created_at timestamptz not null default now(), expires_at timestamptz not null, ip text, user_agent text
);

create table currencies (
  code text primary key, name text not null,
  rate numeric(18,8), -- base-currency value of 1 unit; null = must be typed on entry
  is_active boolean not null default true
);

create table client_categories (id serial primary key, name text not null unique, is_active boolean not null default true);
create table services (
  id serial primary key, name text not null unique,
  grp text not null default 'GENERAL' check (grp in ('GENERAL','CARGO','UMRAH','INVESTOR')),
  is_active boolean not null default true
);
create table airlines (
  id serial primary key, code text not null unique, numeric_code text not null default '', name text not null,
  is_active boolean not null default true
);

create table clients (
  id serial primary key, code text not null unique, name text not null,
  category_id int references client_categories(id), client_type text not null default 'Individual',
  cr_name text not null default '', cr_no text not null default '', vat_no text not null default '',
  email text not null default '', mobile text not null default '', mobile2 text not null default '',
  address text not null default '', contact_person text not null default '', source text not null default '',
  commission_pct numeric(6,2) not null default 0, credit_limit numeric(16,2) not null default 0,
  branch_id int not null references branches(id), relation_user_id int references users(id),
  is_walkin boolean not null default false, is_active boolean not null default true,
  created_by int references users(id), created_at timestamptz not null default now(), deleted_at timestamptz
);
create index clients_mobile_ix on clients (branch_id, mobile);

create table client_passports (
  id serial primary key, client_id int not null references clients(id), holder_name text not null,
  passport_no text not null, person_type text not null default 'Adult', nid_no text not null default '',
  mobile text not null default '', email text not null default '',
  dob date, issue_date date, expiry_date date, note text not null default '',
  created_by int references users(id), created_at timestamptz not null default now(), deleted_at timestamptz
);
create table client_followups (
  id serial primary key, client_id int not null references clients(id), follow_date date not null,
  purpose text not null, kind text not null default 'Call', status text not null default 'Open',
  feedback text not null default '', next_date date,
  created_by int references users(id), created_at timestamptz not null default now(), deleted_at timestamptz
);
create table quotations (
  id serial primary key, quote_no text not null unique, client_id int not null references clients(id),
  branch_id int not null references branches(id), quote_date date not null, valid_until date,
  title text not null, items jsonb not null default '[]', total numeric(16,2) not null default 0,
  status text not null default 'Open', note text not null default '',
  created_by int references users(id), created_at timestamptz not null default now(), deleted_at timestamptz
);

create table vendors (
  id serial primary key, name text not null unique,
  kind text not null default 'AGENT' check (kind in ('AGENT','PORTAL','AIRLINE','IATA','SUPPLIER')),
  phone text not null default '', email text not null default '', note text not null default '',
  is_active boolean not null default true, created_at timestamptz not null default now()
);

create table accounts (
  id serial primary key, name text not null unique, kind text not null check (kind in ('CASH','BANK','POS')),
  bank_name text not null default '', account_no text not null default '',
  branch_id int not null references branches(id), is_active boolean not null default true,
  created_at timestamptz not null default now()
);

create table heads (
  id serial primary key, name text not null, kind text not null check (kind in ('INCOME','COST','EXPENSE','EQUITY','OTHER')),
  grp text not null default 'GENERAL'
    check (grp in ('TICKET','GENERAL','CARGO','UMRAH','INVESTOR','BUILDING','OPERATING','SYSTEM')),
  system_key text unique, is_active boolean not null default true, sort int not null default 100,
  unique (name, kind)
);

create table voucher_seq (prefix text primary key, last int not null);

-- ---------- the ledger: the single source of every balance and report ----------
create table journals (
  id bigserial primary key, voucher_no text not null, jdate date not null,
  branch_id int not null references branches(id), module text not null, txn_type text not null default '',
  ref_table text not null default '', ref_id bigint, narration text not null default '',
  reference_no text not null default '', created_by int references users(id),
  created_at timestamptz not null default now(), voided_at timestamptz, voided_by int references users(id)
);
create index journals_date_ix on journals (jdate, branch_id) where voided_at is null;
create index journals_ref_ix on journals (ref_table, ref_id);

create table journal_lines (
  id bigserial primary key, journal_id bigint not null references journals(id) on delete cascade,
  entity text not null check (entity in ('HEAD','CLIENT','VENDOR','ACCOUNT')), entity_id int not null,
  debit numeric(16,2) not null default 0 check (debit >= 0),
  credit numeric(16,2) not null default 0 check (credit >= 0),
  check ((debit = 0) <> (credit = 0))
);
create index journal_lines_entity_ix on journal_lines (entity, entity_id);
create index journal_lines_journal_ix on journal_lines (journal_id);

create function assert_journal_balanced() returns trigger language plpgsql as $$
declare d numeric;
begin
  select coalesce(sum(debit - credit), 0) into d from journal_lines where journal_id = new.journal_id;
  if d <> 0 then raise exception 'journal % is not balanced (%)', new.journal_id, d; end if;
  return null;
end $$;
create constraint trigger journal_balanced after insert or update on journal_lines
  deferrable initially deferred for each row execute function assert_journal_balanced();

create view v_ledger as
  select l.id line_id, l.entity, l.entity_id, l.debit, l.credit, j.id journal_id, j.voucher_no, j.jdate, j.branch_id,
         j.module, j.txn_type, j.ref_table, j.ref_id, j.narration, j.reference_no, j.created_by, j.created_at
  from journal_lines l join journals j on j.id = l.journal_id where j.voided_at is null;

-- ---------- sales ----------
create table gds_items (
  id bigserial primary key, source text not null, doc_type text not null default 'TICKET',
  pnr text not null default '', ticket_no text not null default '', passenger text not null default '',
  airline_code text not null default '', route text not null default '',
  issue_date date, flight_date date, return_date date,
  base_fare numeric(16,2) not null default 0, total numeric(16,2) not null default 0, currency text not null default '',
  file_name text not null default '', branch_id int not null references branches(id),
  status text not null default 'PENDING' check (status in ('PENDING','CONVERTED','IGNORED')),
  created_by int references users(id), created_at timestamptz not null default now()
);
create unique index gds_items_uq on gds_items (ticket_no, doc_type, passenger);

create table sales (
  id bigserial primary key, invoice_no text not null unique,
  category text not null check (category in ('TICKET','REISSUE','REFUND','VOID','BAGGAGE','EMD','SERVICE')),
  sale_date date not null, branch_id int not null references branches(id),
  vendor_id int references vendors(id), airline_id int references airlines(id), service_id int references services(id),
  pnr text not null default '', gds_pnr text not null default '', airline_pnr text not null default '',
  ticket_no text not null default '', flight_date date, return_date date, route text not null default '',
  customer_type text not null check (customer_type in ('WALK_IN','REGULAR')),
  client_id int not null references clients(id), passenger_name text not null, mobile text not null default '',
  pax_type text not null default 'Adult', passport_no text not null default '',
  sell numeric(16,2) not null default 0 check (sell >= 0), cost numeric(16,2) not null default 0 check (cost >= 0),
  base_fare numeric(16,2) not null default 0,
  agent_refund numeric(16,2) not null default 0 check (agent_refund >= 0),
  client_refund numeric(16,2) not null default 0 check (client_refund >= 0),
  profit numeric(16,2) generated always as
    (case when category = 'REFUND' then agent_refund - client_refund else sell - cost end) stored,
  op_status text not null default 'ISSUED',
  baggage_qty int not null default 0, baggage_weight text not null default '', baggage_status text not null default '',
  baggage_handler text not null default '', central_pay_date date, baggage_remarks text not null default '',
  group_no text not null default '', original_sale_id bigint references sales(id),
  gds_item_id bigint references gds_items(id),
  sales_by int not null references users(id), remarks text not null default '', journal_id bigint references journals(id),
  created_by int references users(id), created_at timestamptz not null default now(), updated_at timestamptz,
  deleted_at timestamptz
);
create index sales_date_ix on sales (sale_date, branch_id) where deleted_at is null;
create index sales_ticket_ix on sales (ticket_no);
create index sales_pnr_ix on sales (pnr);
create index sales_client_ix on sales (client_id);
create unique index sales_ticket_uq on sales (ticket_no, upper(passenger_name))
  where category = 'TICKET' and deleted_at is null and op_status <> 'VOIDED' and ticket_no <> '';

-- money received from (IN) or paid back to (OUT) a client
create table receipts (
  id bigserial primary key, receipt_no text not null unique, rdate date not null,
  branch_id int not null references branches(id), client_id int not null references clients(id),
  direction text not null default 'IN' check (direction in ('IN','OUT')),
  origin text not null default 'COLLECTION' check (origin in ('SALE','COLLECTION','REFUND')),
  method text not null check (method in ('CASH','BANK')), account_id int not null references accounts(id),
  amount numeric(16,2) not null check (amount > 0),
  currency text, fx_rate numeric(18,8), fx_amount numeric(16,2), trx_no text not null default '',
  note text not null default '', verify_status text not null default 'PENDING'
    check (verify_status in ('PENDING','VERIFIED','REJECTED')),
  verified_by int references users(id), verified_at timestamptz, verify_note text not null default '',
  cash_entry_id bigint, journal_id bigint references journals(id),
  created_by int references users(id), created_at timestamptz not null default now(), deleted_at timestamptz
);
create index receipts_client_ix on receipts (client_id) where deleted_at is null;

-- which credit settled which invoice
create table allocations (
  id bigserial primary key, sale_id bigint not null references sales(id),
  source text not null check (source in ('RECEIPT','REFUND','ADJUSTMENT')), source_id bigint not null,
  amount numeric(16,2) not null check (amount > 0), adate date not null, created_at timestamptz not null default now()
);
create index allocations_sale_ix on allocations (sale_id);
create index allocations_source_ix on allocations (source, source_id);

create table cash_entries (
  id bigserial primary key, voucher_no text not null unique, edate date not null,
  branch_id int not null references branches(id), txn_type text not null,
  head_id int references heads(id), client_id int references clients(id), vendor_id int references vendors(id),
  product text not null default '', sub_type text not null default '', method text not null default '',
  account_id int not null references accounts(id), to_account_id int references accounts(id),
  amount numeric(16,2) not null check (amount > 0), charge numeric(16,2) not null default 0 check (charge >= 0),
  currency text, fx_rate numeric(18,8), fx_amount numeric(16,2),
  reference_no text not null default '', trx_no text not null default '', particulars text not null default '',
  journal_id bigint references journals(id), receipt_id bigint references receipts(id),
  created_by int references users(id), created_at timestamptz not null default now(), deleted_at timestamptz
);
create index cash_entries_date_ix on cash_entries (edate, branch_id) where deleted_at is null;

create table adjustments (
  id bigserial primary key, voucher_no text not null unique, adate date not null,
  branch_id int not null references branches(id), entity text not null check (entity in ('CLIENT','VENDOR')),
  entity_id int not null, direction text not null check (direction in ('DECREASE','INCREASE')),
  amount numeric(16,2) not null check (amount > 0), counter_account_id int references accounts(id),
  note text not null default '', journal_id bigint references journals(id),
  created_by int references users(id), created_at timestamptz not null default now(), deleted_at timestamptz
);

create table memos (
  id bigserial primary key, kind text not null check (kind in ('ADM','ACM')), voucher_no text not null unique,
  memo_no text not null, mdate date not null, branch_id int not null references branches(id),
  vendor_id int not null references vendors(id), airline_id int references airlines(id),
  ticket_no text not null default '', amount numeric(16,2) not null check (amount > 0),
  charge_client_id int references clients(id), reason text not null default '',
  status text not null default 'ACCEPTED' check (status in ('ACCEPTED','DISPUTED','CANCELLED')),
  journal_id bigint references journals(id),
  created_by int references users(id), created_at timestamptz not null default now(), deleted_at timestamptz
);

create table plv_schemes (
  id serial primary key, airline_id int not null references airlines(id), title text not null,
  pct numeric(7,4) not null check (pct > 0 and pct <= 100), start_date date not null, end_date date not null,
  is_active boolean not null default true, remarks text not null default '',
  created_by int references users(id), created_at timestamptz not null default now(), deleted_at timestamptz,
  check (end_date >= start_date)
);
create table plv_receipts (
  id serial primary key, voucher_no text not null unique, scheme_id int not null references plv_schemes(id),
  pdate date not null, account_id int not null references accounts(id), amount numeric(16,2) not null check (amount > 0),
  remarks text not null default '', branch_id int not null references branches(id), journal_id bigint references journals(id),
  created_by int references users(id), created_at timestamptz not null default now(), deleted_at timestamptz
);

create table recon_batches (
  id bigserial primary key, batch_no text not null unique, kind text not null check (kind in ('BANK','VENDOR','IATA')),
  branch_id int not null references branches(id), account_id int references accounts(id), vendor_id int references vendors(id),
  file_name text not null, period_from date, period_to date,
  file_opening numeric(16,2), file_closing numeric(16,2), soft_opening numeric(16,2), soft_closing numeric(16,2),
  summary jsonb not null default '{}', created_by int references users(id), created_at timestamptz not null default now(),
  deleted_at timestamptz
);
create table recon_items (
  id bigserial primary key, batch_id bigint not null references recon_batches(id) on delete cascade, row_no int,
  idate date, reference text not null default '', description text not null default '',
  file_amount numeric(16,2), soft_amount numeric(16,2), diff numeric(16,2) not null default 0,
  status text not null check (status in ('MATCHED','AMOUNT_DIFF','ONLY_IN_FILE','ONLY_IN_SOFTWARE')),
  match_voucher text not null default ''
);
create index recon_items_batch_ix on recon_items (batch_id);

create table files (
  id bigserial primary key, stored_name text not null unique, name text not null, mime text not null, size int not null,
  branch_id int not null references branches(id), entity text not null default '', entity_id bigint,
  uploaded_by int references users(id), created_at timestamptz not null default now()
);
create index files_entity_ix on files (entity, entity_id);

create table audit_logs (
  id bigserial primary key, at timestamptz not null default now(), user_id int references users(id),
  branch_id int references branches(id), action text not null, entity text not null, entity_id text not null default '',
  summary text not null default '', detail jsonb, ip text
);
create index audit_logs_at_ix on audit_logs (at desc);

-- every sale with what was paid and what is still due
create view v_sales as
  select s.*, b.name branch_name, v.name vendor_name, a.code airline_code, a.name airline_name, sv.name service_name,
         sv.grp service_grp, c.name client_name, c.code client_code, u.name sales_by_name,
         coalesce(p.cash, 0) cash_received, coalesce(p.bank, 0) bank_received, coalesce(p.other, 0) other_settled,
         coalesce(p.total, 0) paid,
         case when s.category = 'REFUND' or s.op_status = 'VOIDED' then 0 else s.sell - coalesce(p.total, 0) end due,
         coalesce(r.cash, 0) refund_cash, coalesce(r.bank, 0) refund_bank, coalesce(r.applied, 0) refund_applied,
         case when s.category = 'REFUND' then s.client_refund - coalesce(r.cash,0) - coalesce(r.bank,0) - coalesce(r.applied,0)
              else 0 end refund_unpaid,
         case when s.op_status = 'VOIDED' then 'VOIDED'
              when s.category = 'REFUND' then
                case when s.client_refund - coalesce(r.cash,0) - coalesce(r.bank,0) - coalesce(r.applied,0) <= 0
                     then 'REFUNDED' else 'REFUND DUE' end
              when s.sell - coalesce(p.total, 0) <= 0 then 'PAID'
              when coalesce(p.total, 0) > 0 then 'PARTIAL' else 'DUE' end pay_status
  from sales s
  join branches b on b.id = s.branch_id
  join clients c on c.id = s.client_id
  join users u on u.id = s.sales_by
  left join vendors v on v.id = s.vendor_id
  left join airlines a on a.id = s.airline_id
  left join services sv on sv.id = s.service_id
  left join lateral (
    select sum(al.amount) total,
           sum(al.amount) filter (where al.source = 'RECEIPT' and rc.method = 'CASH') cash,
           sum(al.amount) filter (where al.source = 'RECEIPT' and rc.method = 'BANK') bank,
           sum(al.amount) filter (where al.source <> 'RECEIPT') other
    from allocations al left join receipts rc on al.source = 'RECEIPT' and rc.id = al.source_id
    where al.sale_id = s.id and s.category <> 'REFUND'
  ) p on true
  left join lateral (
    select (select sum(al.amount) from allocations al join receipts rc on rc.id = al.source_id
             where al.source = 'RECEIPT' and al.sale_id = s.id and rc.method = 'CASH') cash,
           (select sum(al.amount) from allocations al join receipts rc on rc.id = al.source_id
             where al.source = 'RECEIPT' and al.sale_id = s.id and rc.method = 'BANK') bank,
           (select sum(al.amount) from allocations al where al.source = 'REFUND' and al.source_id = s.id) applied
    where s.category = 'REFUND'
  ) r on true
  where s.deleted_at is null;
