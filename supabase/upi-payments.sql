-- NomNom: pay by UPI for table orders. Run once in Supabase → SQL Editor, after orders.sql. Safe to run again.
-- The restaurant's own UPI ID lives in the menu (menus.data.payments.upi). After ordering, the guest's phone opens
-- a UPI app with that UPI ID and the order total filled in, so the money goes straight to the restaurant's account.
-- A UPI app never tells a website whether a payment went through, so staff confirm it on the order board:
--   pay = null          pay at the counter (no UPI ID, or the guest didn't choose UPI)
--   pay = 'upi_pending' the guest opened the UPI pay screen
--   pay = 'upi_claimed' the guest tapped "I've paid": staff check their UPI app or bank, then tap "Mark paid"
--   pay = 'paid'        staff confirmed it (only the owner can set this)
alter table public.orders add column if not exists pay text;
alter table public.orders add column if not exists pay_claimed_at timestamptz;
alter table public.orders add column if not exists paid_at timestamptz;
do $$ begin
  alter table public.orders add constraint orders_pay_check check (pay in ('upi_pending', 'upi_claimed', 'paid'));
exception when duplicate_object then null; end $$;

-- Stamps the payment times, whoever changes it.
create or replace function public.orders_pay_stamp()
returns trigger
language plpgsql
as $$
begin
  if new.pay is distinct from old.pay then
    if new.pay = 'upi_claimed' and new.pay_claimed_at is null then new.pay_claimed_at := now(); end if;
    new.paid_at := case when new.pay = 'paid' then now() else null end;
  else
    new.paid_at := old.paid_at; new.pay_claimed_at := old.pay_claimed_at;
  end if;
  return new;
end $$;
drop trigger if exists orders_pay_stamp on public.orders;
create trigger orders_pay_stamp before update on public.orders for each row execute function public.orders_pay_stamp();

-- The guest's phone moves its own order to 'upi_pending' or 'upi_claimed' (needs the order's random id).
-- It can never mark an order paid, and never moves a claimed or paid order back.
create or replace function public.order_pay(p_id uuid, p_state text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  o public.orders;
  upi text;
begin
  if p_state not in ('upi_pending', 'upi_claimed') then raise exception 'Not allowed.'; end if;
  select * into o from public.orders where id = p_id for update;
  if o.id is null then raise exception 'We couldn''t find this order.'; end if;
  select data -> 'payments' ->> 'upi' into upi from public.menus where slug = o.slug;
  if coalesce(trim(upi), '') = '' then raise exception 'This restaurant takes payment at the counter.'; end if;
  if o.status = 'cancelled' then raise exception 'This order was cancelled.'; end if;
  if o.created_at < now() - interval '1 day' then raise exception 'This order is too old to pay online. Please pay at the counter.'; end if;
  if o.pay = 'paid' or (o.pay = 'upi_claimed' and p_state = 'upi_pending') then
    return jsonb_build_object('pay', o.pay);
  end if;
  update public.orders set pay = p_state where id = p_id;
  return jsonb_build_object('pay', p_state);
end $$;
revoke all on function public.order_pay(uuid, text) from public;
grant execute on function public.order_pay(uuid, text) to anon, authenticated;

-- The guest's order screen follows the payment too.
create or replace function public.order_status(p_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object('status', status, 'number', number, 'pay', pay, 'total', subtotal) from public.orders where id = p_id;
$$;
revoke all on function public.order_status(uuid) from public;
grant execute on function public.order_status(uuid) to anon, authenticated;

select 'upi payments ok' as result;
