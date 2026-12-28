alter table movements
  add column if not exists voided_at timestamptz,
  add column if not exists voided_by_user_id bigint references app_users(id),
  add column if not exists void_reason text;

alter table box_transfers
  add column if not exists voided_at timestamptz,
  add column if not exists voided_by_user_id bigint references app_users(id),
  add column if not exists void_reason text;

alter table inventory_stock_movements
  add column if not exists reversal_of_id bigint references inventory_stock_movements(id);

create unique index if not exists inventory_stock_reversal_idx
  on inventory_stock_movements(reversal_of_id) where reversal_of_id is not null;

create table if not exists box_closures (
  id bigserial primary key,
  payment_method text not null,
  closure_date date not null default ((now() at time zone 'America/Bogota')::date),
  expected numeric(16,2) not null,
  counted numeric(14,2) not null check (counted >= 0),
  notes text not null default '',
  registered_by_user_id bigint not null references app_users(id),
  created_at timestamptz not null default now(),
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  reviewed_at timestamptz,
  reviewed_by_user_id bigint references app_users(id),
  review_reason text,
  adjustment_id bigint unique references box_balance_adjustments(id)
);

create unique index if not exists box_closures_pending_idx
  on box_closures(payment_method) where status = 'pending';
create unique index if not exists box_closures_daily_idx
  on box_closures(payment_method, closure_date) where status = 'approved';
