-- food and building services, staff and sub-agent ledgers, sales targets, messages, password reset

alter table services drop constraint services_grp_check;
alter table services add constraint services_grp_check check (grp in ('GENERAL','CARGO','UMRAH','INVESTOR','BUILDING','FOOD'));
alter table services add column default_sell numeric(16,2) not null default 0 check (default_sell >= 0),
  add column default_cost numeric(16,2) not null default 0 check (default_cost >= 0), add column note text not null default '';

alter table heads drop constraint heads_grp_check;
alter table heads add constraint heads_grp_check check (grp in ('TICKET','GENERAL','CARGO','UMRAH','INVESTOR','BUILDING','FOOD','OPERATING','SYSTEM'));
insert into heads (name, kind, grp, system_key, sort) values ('Food Sales','INCOME','FOOD','FOOD_SALES',251), ('Food Cost','COST','FOOD','FOOD_COST',252) on conflict (name, kind) do update set grp='FOOD', system_key=excluded.system_key;
update heads set system_key='BUILDING_SALES' where name='Building Rent Collection' and kind='INCOME' and system_key is null;
update heads set system_key='BUILDING_COST' where name='Building Expense' and kind='COST' and system_key is null;
insert into heads (name, kind, grp, system_key, sort)
  select n, k, 'BUILDING', s, 280 from (values ('Building Sales','INCOME','BUILDING_SALES'), ('Building Cost','COST','BUILDING_COST')) v(n,k,s)
  where not exists (select 1 from heads h where h.system_key = v.s);
insert into services (name, grp) values ('Breakfast','FOOD'), ('Lunch','FOOD'), ('Dinner','FOOD'), ('Full board, 3 meals','FOOD'), ('Building Rent','BUILDING') on conflict (name) do nothing;

alter table vendors drop constraint vendors_kind_check;
alter table vendors add constraint vendors_kind_check check (kind in ('AGENT','PORTAL','AIRLINE','IATA','SUPPLIER','SUB_AGENT','STAFF'));

create table targets (
  id serial primary key, title text not null, scope text not null check (scope in ('AGENCY','BRANCH','STAFF')),
  branch_id int references branches(id), user_id int references users(id),
  metric text not null check (metric in ('SALES','PROFIT','TICKETS')), amount numeric(16,2) not null check (amount > 0),
  start_date date not null, end_date date not null check (end_date >= start_date), reward text not null default '',
  created_by int references users(id), created_at timestamptz not null default now(), deleted_at timestamptz,
  check ((scope = 'BRANCH') = (branch_id is not null) and (scope = 'STAFF') = (user_id is not null))
);

alter table quotations add column updated_at timestamptz, add column sale_id bigint references sales(id);
alter table cash_entries add column updated_at timestamptz;
alter table receipts add column updated_at timestamptz;

-- messages wait here and are sent after the entry itself is safely saved
create table outbox (
  id bigserial primary key, channel text not null check (channel in ('EMAIL','SMS')), recipient text not null,
  subject text not null default '', body text not null, status text not null default 'PENDING' check (status in ('PENDING','SENT','FAILED')),
  tries int not null default 0, error text not null default '', next_at timestamptz not null default now(),
  branch_id int references branches(id), created_by int references users(id), created_at timestamptz not null default now(), sent_at timestamptz
);
create index outbox_due_ix on outbox (next_at) where status = 'PENDING';

-- passwords of the mail and SMS services: never sent back to a browser
create table secrets (key text primary key, value text not null);

create table password_resets (
  token_hash text primary key, user_id int not null references users(id) on delete cascade,
  expires_at timestamptz not null, created_at timestamptz not null default now()
);

-- who could delete cashbook entries may also correct them
update roles set permissions = array_append(permissions, 'cashbook.edit') where 'cashbook.delete' = any(permissions) and not 'cashbook.edit' = any(permissions);
update roles set permissions = array_append(permissions, 'targets.view') where 'reports.view' = any(permissions) and not is_system and not 'targets.view' = any(permissions);
update roles set permissions = array_append(permissions, 'targets.manage') where 'masters.manage' = any(permissions) and not 'targets.manage' = any(permissions);
