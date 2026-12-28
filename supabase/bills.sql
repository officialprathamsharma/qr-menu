-- NomNom: GST bills (dashboard → Bills). Run once in Supabase → SQL Editor, after staff-access.sql. Safe to run again.
-- The restaurant's bill details (legal name, address, GSTIN, rates, number series) live in bill_settings: only the owner
-- changes them, people with "bills" access read them. Bills are written only by issue_bill(), which gives each bill the
-- next number in the financial year with no gaps, copies the seller's details onto it, and checks the sums. A bill is
-- never edited or deleted: a wrong one is cancelled (its number stays used) and a new one is made.

create table if not exists public.bill_settings (
  slug        text primary key references public.menus (slug) on delete cascade,
  data        jsonb not null default '{}'::jsonb,
  updated_at  timestamptz not null default now()
);
alter table public.bill_settings enable row level security;
drop policy if exists "staff read bill settings" on public.bill_settings;
create policy "staff read bill settings" on public.bill_settings
  for select to authenticated using (public.can_do(slug, 'bills'));
drop policy if exists "owners add bill settings" on public.bill_settings;
create policy "owners add bill settings" on public.bill_settings
  for insert to authenticated with check (public.owns_outlet(slug));
drop policy if exists "owners change bill settings" on public.bill_settings;
create policy "owners change bill settings" on public.bill_settings
  for update to authenticated using (public.owns_outlet(slug)) with check (public.owns_outlet(slug));

create table if not exists public.bills (
  id            uuid primary key,             -- made by the dashboard, so a repeated tap can't make two bills
  slug          text not null references public.menus (slug) on delete cascade,
  number        text not null,                -- e.g. HAM/2627/00001 (16 characters at most, GST rule 46)
  fy            text not null,                -- financial year, e.g. 2627
  seq           int  not null,
  status        text not null default 'issued' check (status in ('issued', 'cancelled')),
  place         text,
  customer      text,
  total         numeric(12, 2) not null,
  pay           text not null default 'unpaid' check (pay in ('unpaid', 'cash', 'card', 'upi', 'bank', 'other')),
  data          jsonb not null,               -- everything printed: seller, customer, stay, lines, taxes, totals
  issued_by     text,
  created_at    timestamptz not null default now(),
  cancelled_at  timestamptz,
  cancelled_by  text,
  cancel_reason text,
  unique (slug, number),
  unique (slug, fy, seq)
);
create index if not exists bills_slug_created on public.bills (slug, created_at desc);
create index if not exists bills_number on public.bills (number);
alter table public.bills enable row level security;
drop policy if exists "staff read bills" on public.bills;
create policy "staff read bills" on public.bills for select to authenticated using (public.can_do(slug, 'bills'));
revoke insert, update, delete on public.bills from anon, authenticated;

-- Which bill an order is on, so nothing is billed twice.
alter table public.orders add column if not exists bill_id uuid references public.bills (id) on delete set null;

create or replace function public.orders_stamp()
returns trigger
language plpgsql
as $$
begin
  if new.status is distinct from old.status then
    if new.status = 'accepted' and new.accepted_at is null then new.accepted_at := now(); end if;
    if new.status = 'ready' and new.ready_at is null then new.ready_at := now(); end if;
    if new.status in ('served', 'cancelled') and new.closed_at is null then new.closed_at := now(); end if;
  end if;
  -- Staff may only change status, payment and the "punched" flag, never items or prices; bill_id only through bills.
  new.items := old.items; new.subtotal := old.subtotal; new.slug := old.slug; new.number := old.number;
  new.table_no := old.table_no; new.created_at := old.created_at;
  if coalesce(current_setting('nomnom.trusted', true), '') <> 'on' and pg_trigger_depth() < 2 then new.bill_id := old.bill_id; end if;
  return new;
end $$;

create or replace function public.issue_bill(p_id uuid, p_slug text, p_bill jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  b       public.bills;
  cfg     jsonb;
  t       jsonb := p_bill -> 'totals';
  oids    uuid[] := coalesce((select array_agg(distinct x::uuid) from jsonb_array_elements_text(coalesce(p_bill -> 'order_ids', '[]')) x), '{}');
  ist     timestamp := now() at time zone 'Asia/Kolkata';
  yr      int := extract(year from ist)::int - case when extract(month from ist) < 4 then 1 else 0 end;
  yfy     text := lpad((yr % 100)::text, 2, '0') || lpad(((yr + 1) % 100)::text, 2, '0');
  pre     text;
  sq      int;
  num     text;
  taxsum  numeric;
  expect  numeric;
  who     text;
  n       int;
begin
  if not public.can_do(p_slug, 'bills') then raise exception 'Your login can''t make bills. Ask the owner for access.'; end if;
  select * into b from public.bills where id = p_id;
  if b.id is not null then
    if b.slug <> p_slug then raise exception 'This bill belongs to another restaurant.'; end if;
    return to_jsonb(b); -- the same tap sent twice
  end if;
  select data into cfg from public.bill_settings where slug = p_slug;
  if cfg is null or coalesce(cfg ->> 'legalName', '') = '' then raise exception 'Fill in your bill details first.'; end if;
  if jsonb_typeof(p_bill -> 'lines') <> 'array' or jsonb_array_length(p_bill -> 'lines') = 0 then raise exception 'Add at least one item to the bill.'; end if;
  if jsonb_array_length(p_bill -> 'lines') > 300 or length(p_bill::text) > 200000 then raise exception 'This bill is too long. Split it in two.'; end if;

  -- The sums are worked out on the dashboard; a bill that doesn't add up is refused.
  taxsum := coalesce((select sum((x ->> 'cgst')::numeric + (x ->> 'sgst')::numeric + coalesce((x ->> 'vat')::numeric, 0)) from jsonb_array_elements(coalesce(t -> 'rates', '[]')) x), 0);
  expect := coalesce((select sum((x ->> 'taxable')::numeric) from jsonb_array_elements(coalesce(t -> 'rates', '[]')) x), 0) + taxsum + coalesce((t ->> 'roundOff')::numeric, 0);
  if not coalesce((t ->> 'total')::numeric >= 0 and abs(expect - (t ->> 'total')::numeric) <= 0.01 and abs(coalesce((t ->> 'roundOff')::numeric, 0)) <= 0.5
                  and jsonb_typeof(t -> 'rates') = 'array' and jsonb_array_length(t -> 'rates') > 0, false)
     or exists (select 1 from jsonb_array_elements(t -> 'rates') x where not coalesce((x ->> 'taxable')::numeric >= 0 and (x ->> 'cgst')::numeric >= 0
                and (x ->> 'cgst')::numeric = (x ->> 'sgst')::numeric and (x ->> 'gst')::numeric between 0 and 40
                and abs((x ->> 'cgst')::numeric + (x ->> 'sgst')::numeric - (x ->> 'taxable')::numeric * (x ->> 'gst')::numeric / 100) <= 0.03, false)) then
    raise exception 'The bill doesn''t add up. Refresh the page and try again.';
  end if;
  if coalesce(cfg ->> 'scheme', 'regular') <> 'regular'
     and exists (select 1 from jsonb_array_elements(t -> 'rates') x where (x ->> 'cgst')::numeric + (x ->> 'sgst')::numeric > 0) then
    raise exception 'GST can be charged only by a business registered under the regular scheme.';
  end if;

  perform set_config('nomnom.trusted', 'on', true);
  -- The orders must be this restaurant's and not on another bill.
  if cardinality(oids) > 0 then
    perform 1 from public.orders where id = any (oids) for update;
    select count(*) into n from public.orders where id = any (oids) and slug = p_slug and bill_id is null and status <> 'cancelled';
    if n <> cardinality(oids) then raise exception 'One of these orders was cancelled or is already on a bill. Refresh and try again.'; end if;
  end if;

  perform pg_advisory_xact_lock(hashtext('bills:' || p_slug));
  pre := upper(left(regexp_replace(coalesce(cfg ->> 'prefix', ''), '[^A-Za-z0-9-]', '', 'g'), 4));
  select coalesce(max(seq), 0) + 1 into sq from public.bills where slug = p_slug and fy = yfy;
  if cfg ->> 'startFy' = yfy then sq := greatest(sq, coalesce((cfg ->> 'startNo')::int, 1)); end if;
  num := case when pre = '' then '' else pre || '/' end || yfy || '/' || case when sq < 100000 then lpad(sq::text, 5, '0') else sq::text end;
  -- Outlets sharing one GSTIN need different series: a number can be used once per GSTIN in a year.
  if coalesce(cfg ->> 'gstin', '') <> '' and exists (select 1 from public.bills x where x.number = num and x.slug <> p_slug and x.data #>> '{seller,gstin}' = cfg ->> 'gstin') then
    raise exception 'Another outlet with the same GSTIN already used bill number %. Give this outlet its own bill prefix in Bill details.', num;
  end if;
  select email into who from auth.users where id = auth.uid();

  insert into public.bills (id, slug, number, fy, seq, place, customer, total, pay, data, issued_by)
  values (p_id, p_slug, num, yfy, sq, left(nullif(p_bill ->> 'place', ''), 40), left(nullif(p_bill #>> '{customer,name}', ''), 120),
          (t ->> 'total')::numeric, coalesce(nullif(p_bill ->> 'pay', ''), 'unpaid'),
          (p_bill - 'seller') || jsonb_build_object('seller', cfg - 'startNo' - 'startFy'), who)
  returning * into b;
  if cardinality(oids) > 0 then
    update public.orders set bill_id = b.id, pay = case when b.pay = 'upi' then 'paid' else pay end where id = any (oids);
  end if;
  perform set_config('nomnom.trusted', 'off', true);
  return to_jsonb(b);
end $$;
revoke all on function public.issue_bill(uuid, text, jsonb) from public;
grant execute on function public.issue_bill(uuid, text, jsonb) to authenticated;

create or replace function public.set_bill_pay(p_id uuid, p_pay text) returns void
language plpgsql security definer set search_path = public as $$
declare b public.bills;
begin
  select * into b from public.bills where id = p_id for update;
  if b.id is null or not public.can_do(b.slug, 'bills') then raise exception 'We couldn''t find this bill.'; end if;
  if b.status = 'cancelled' then raise exception 'This bill is cancelled.'; end if;
  update public.bills set pay = p_pay where id = p_id;
  if p_pay = 'upi' then update public.orders set pay = 'paid' where bill_id = p_id and pay is distinct from 'paid'; end if;
end $$;
revoke all on function public.set_bill_pay(uuid, text) from public;
grant execute on function public.set_bill_pay(uuid, text) to authenticated;

-- Cancelling keeps the bill and its number, and frees its orders for a new bill.
create or replace function public.cancel_bill(p_id uuid, p_reason text) returns void
language plpgsql security definer set search_path = public as $$
declare b public.bills;
begin
  select * into b from public.bills where id = p_id for update;
  if b.id is null or not public.can_do(b.slug, 'bills') then raise exception 'We couldn''t find this bill.'; end if;
  if b.status = 'cancelled' then return; end if;
  if nullif(trim(p_reason), '') is null then raise exception 'Say why the bill is cancelled.'; end if;
  perform set_config('nomnom.trusted', 'on', true);
  update public.bills set status = 'cancelled', cancelled_at = now(), cancel_reason = left(trim(p_reason), 200),
         cancelled_by = (select email from auth.users where id = auth.uid()) where id = p_id;
  update public.orders set bill_id = null where bill_id = p_id;
  perform set_config('nomnom.trusted', 'off', true);
end $$;
revoke all on function public.cancel_bill(uuid, text) from public;
grant execute on function public.cancel_bill(uuid, text) to authenticated;

select 'bills ok' as result;
