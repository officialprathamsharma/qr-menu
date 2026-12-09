-- NomNom: extras (sauces, toppings, add-ons), WhatsApp orders saved for the owner, and owners switching WhatsApp
-- Ordering on themselves. Run once in Supabase → SQL Editor, after guest-details.sql. Safe to run again.
--
-- Extras: the menu keeps one list, menus.data.extras = [{ id, name, price, available? }] (price 0 = free), and each
-- dish lists the ones guests may add, dish.extras = [extra ids]. Guests tick them when adding the dish; the server
-- prices them from the published menu, like dishes and sizes, so prices can't be changed in the browser.
-- An order line then reads { id, name, qty, price (one portion with its extras), extras: [{ id, name, price }], … }.
--
-- WhatsApp orders: the guest's order still opens in WhatsApp, and is now also saved in public.orders
-- (source = 'whatsapp', with the delivery address and how they'll pay), so the owner sees every order in the dashboard.

alter table public.orders add column if not exists source text not null default 'table';
alter table public.orders add column if not exists address text;
alter table public.orders add column if not exists pay_method text; -- WhatsApp orders: 'upi' (paying now) or 'cod'

-- One order line, priced from the published menu (m). Returns null for a quantity of 0. Used by place_order()
-- and place_whatsapp_order(); not callable from the browser.
create or replace function public.order_line(m jsonb, it jsonb)
returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  d     jsonb;
  sz    jsonb;
  e     jsonb;
  eid   text;
  ex    jsonb := '[]'::jsonb;
  price numeric;
  nm    text;
  q     int := least(greatest(coalesce((it ->> 'qty')::int, 0), 0), 20);
begin
  if q = 0 then return null; end if;
  select x into d from jsonb_array_elements(m -> 'dishes') x where x ->> 'id' = it ->> 'id' limit 1;
  if d is null then raise exception 'An item in your order is no longer on the menu. Please refresh.'; end if;
  if (d ->> 'available') = 'false' then raise exception '% is sold out right now.', d ->> 'name'; end if;
  nm := d ->> 'name';
  if jsonb_typeof(d -> 'sizes') = 'array' and jsonb_array_length(d -> 'sizes') > 0 then
    select x into sz from jsonb_array_elements(d -> 'sizes') x where x ->> 'label' = it ->> 'size' limit 1;
    if sz is null then raise exception 'Please choose a size for %.', d ->> 'name'; end if;
    if (sz ->> 'available') = 'false' then raise exception '% (%) is sold out right now.', d ->> 'name', sz ->> 'label'; end if;
    price := coalesce((sz ->> 'price')::numeric, 0);
    nm := nm || ' (' || (sz ->> 'label') || ')';
  else
    if d -> 'price' is null or jsonb_typeof(d -> 'price') = 'null' or (d ->> 'price') = '' then
      raise exception 'Please ask our staff for the price of %.', d ->> 'name';
    end if;
    price := (d ->> 'price')::numeric;
  end if;
  if jsonb_typeof(it -> 'extras') = 'array' then
    if jsonb_array_length(it -> 'extras') > 15 then raise exception 'Too many extras on %.', d ->> 'name'; end if;
    for eid in select distinct x from jsonb_array_elements_text(it -> 'extras') x loop
      if coalesce(jsonb_typeof(d -> 'extras'), '') <> 'array' or not coalesce((d -> 'extras') ? eid, false) then
        raise exception 'An extra for % is no longer offered. Please refresh the menu.', d ->> 'name';
      end if;
      select x into e from jsonb_array_elements(m -> 'extras') x where x ->> 'id' = eid limit 1;
      if e is null then raise exception 'An extra for % is no longer offered. Please refresh the menu.', d ->> 'name'; end if;
      if (e ->> 'available') = 'false' then raise exception '% is not available right now.', e ->> 'name'; end if;
      ex := ex || jsonb_build_array(jsonb_build_object('id', eid, 'name', e ->> 'name', 'price', coalesce((e ->> 'price')::numeric, 0)));
      price := price + coalesce((e ->> 'price')::numeric, 0);
    end loop;
  end if;
  return jsonb_build_object('id', d ->> 'id', 'name', nm, 'qty', q, 'price', price,
      'category', d ->> 'category', 'video', coalesce(d ->> 'video', '') <> '')
    || case when sz is null then '{}'::jsonb else jsonb_build_object('size', sz ->> 'label') end
    || case when jsonb_array_length(ex) = 0 then '{}'::jsonb else jsonb_build_object('extras', ex) end;
end $$;
revoke all on function public.order_line(jsonb, jsonb) from public, anon, authenticated;

-- Table orders (same arguments as before, so phones running the older page keep working).
create or replace function public.place_order(p_slug text, p_table text, p_items jsonb, p_note text default null,
  p_name text default null, p_phone text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  m      jsonb;
  it     jsonb;
  ln     jsonb;
  lines  jsonb := '[]'::jsonb;
  total  numeric := 0;
  n      int;
  tbl    text := left(nullif(trim(p_table), ''), 12);
  gname  text := left(nullif(trim(p_name), ''), 60);
  gphone text := nullif(regexp_replace(regexp_replace(coalesce(p_phone, ''), '\D', '', 'g'), '^(91|0)(?=\d{10}$)', ''), '');
  o      public.orders;
  day0   timestamptz := (date_trunc('day', now() at time zone 'Asia/Kolkata')) at time zone 'Asia/Kolkata';
begin
  select data into m from public.menus where slug = p_slug;
  if m is null or jsonb_typeof(m -> 'dishes') <> 'array' then
    raise exception 'This menu is not available for ordering.';
  end if;
  if coalesce((m -> 'ordering' ->> 'enabled')::boolean, false) is not true then
    raise exception 'Ordering from the table is switched off. Please order with our staff.';
  end if;
  if gphone is not null and gphone !~ '^\d{10}$' then raise exception 'Please enter a 10-digit phone number.'; end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 or jsonb_array_length(p_items) > 40 then
    raise exception 'Your order is empty.';
  end if;
  for it in select * from jsonb_array_elements(p_items) loop
    ln := public.order_line(m, it);
    continue when ln is null;
    lines := lines || jsonb_build_array(ln);
    total := total + (ln ->> 'qty')::int * (ln ->> 'price')::numeric;
  end loop;
  if jsonb_array_length(lines) = 0 then raise exception 'Your order is empty.'; end if;
  -- Simple abuse guard: at most 6 orders per table every 10 minutes.
  if (select count(*) from public.orders
      where slug = p_slug and table_no is not distinct from tbl and created_at > now() - interval '10 minutes') >= 6 then
    raise exception 'Too many orders from this table. Please ask our staff.';
  end if;
  perform pg_advisory_xact_lock(hashtext('orders:' || p_slug));
  select coalesce(max(number), 0) + 1 into n from public.orders where slug = p_slug and created_at >= day0;
  insert into public.orders (slug, number, table_no, items, note, subtotal, guest_name, guest_phone, source)
  values (p_slug, n, tbl, lines, left(nullif(trim(p_note), ''), 300), total, gname, gphone, 'table')
  returning * into o;
  return jsonb_build_object('id', o.id, 'number', o.number, 'total', o.subtotal, 'items', o.items);
end $$;
revoke all on function public.place_order(text, text, jsonb, text, text, text) from public;
grant execute on function public.place_order(text, text, jsonb, text, text, text) to anon, authenticated;

-- WhatsApp orders: saved when the guest taps "Send order on WhatsApp" (the chat with the restaurant opens as before).
create or replace function public.place_whatsapp_order(p_slug text, p_items jsonb, p_name text, p_phone text,
  p_address text, p_note text default null, p_pay text default null, p_ref text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  m      jsonb;
  mn     public.menus;
  it     jsonb;
  ln     jsonb;
  lines  jsonb := '[]'::jsonb;
  total  numeric := 0;
  n      int;
  gname  text := left(nullif(trim(p_name), ''), 60);
  gphone text := nullif(regexp_replace(regexp_replace(coalesce(p_phone, ''), '\D', '', 'g'), '^(91|0)(?=\d{10}$)', ''), '');
  addr   text := left(nullif(trim(p_address), ''), 300);
  note   text := left(nullif(trim(concat_ws(' · ', nullif(trim(p_note), ''), case when nullif(trim(p_ref), '') is not null then 'Ref ' || left(trim(p_ref), 20) end)), ''), 330);
  o      public.orders;
  day0   timestamptz := (date_trunc('day', now() at time zone 'Asia/Kolkata')) at time zone 'Asia/Kolkata';
begin
  select * into mn from public.menus where slug = p_slug;
  m := mn.data;
  if m is null or jsonb_typeof(m -> 'dishes') <> 'array' or mn.suspended or mn.archived_at is not null then
    raise exception 'This menu is not available for ordering.';
  end if;
  if coalesce((m -> 'whatsappOrdering' ->> 'enabled')::boolean, false) is not true then
    raise exception 'WhatsApp ordering is switched off.';
  end if;
  if gname is null then raise exception 'Please enter your name.'; end if;
  if gphone is null or gphone !~ '^\d{10}$' then raise exception 'Please enter a 10-digit phone number.'; end if;
  if addr is null then raise exception 'Please enter your delivery address.'; end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 or jsonb_array_length(p_items) > 40 then
    raise exception 'Your order is empty.';
  end if;
  for it in select * from jsonb_array_elements(p_items) loop
    ln := public.order_line(m, it);
    continue when ln is null;
    lines := lines || jsonb_build_array(ln);
    total := total + (ln ->> 'qty')::int * (ln ->> 'price')::numeric;
  end loop;
  if jsonb_array_length(lines) = 0 then raise exception 'Your order is empty.'; end if;
  -- Abuse guard: at most 5 WhatsApp orders per phone number every 10 minutes.
  if (select count(*) from public.orders
      where slug = p_slug and source = 'whatsapp' and guest_phone = gphone and created_at > now() - interval '10 minutes') >= 5 then
    raise exception 'Too many orders from this number. Please wait a few minutes.';
  end if;
  perform pg_advisory_xact_lock(hashtext('orders:' || p_slug));
  select coalesce(max(number), 0) + 1 into n from public.orders where slug = p_slug and created_at >= day0;
  insert into public.orders (slug, number, table_no, items, note, subtotal, guest_name, guest_phone, source, address, pay_method)
  values (p_slug, n, null, lines, note, total, gname, gphone, 'whatsapp', addr,
          case when p_pay in ('upi', 'cod') then p_pay end)
  returning * into o;
  return jsonb_build_object('id', o.id, 'number', o.number, 'total', o.subtotal);
end $$;
revoke all on function public.place_whatsapp_order(text, jsonb, text, text, text, text, text, text) from public;
grant execute on function public.place_whatsapp_order(text, jsonb, text, text, text, text, text, text) to anon, authenticated;

-- Push alert title says where the order came from (push.sql must have been run; this only updates its text).
create or replace function public.push_on_order()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare txt text;
begin
  select string_agg((i ->> 'qty') || ' × ' || (i ->> 'name'), ', ') into txt from jsonb_array_elements(new.items) i;
  perform public.push_notify(new.slug,
    'New order #' || new.number || case when new.source = 'whatsapp' then ' · WhatsApp delivery' else coalesce(' · Table ' || new.table_no, '') end,
    left(coalesce(txt, ''), 140) || ' · ₹' || trim(to_char(new.subtotal, 'FM999999990.##')),
    new.id::text);
  return new;
end $$;

-- Owners can now switch WhatsApp Ordering on and off themselves (Orders tab), so the guard from
-- whatsapp-ordering.sql that kept the super admin's setting goes.
drop trigger if exists menus_guard_whatsapp on public.menus;
drop function if exists public.menus_guard_whatsapp();

select 'extras and whatsapp orders ok' as result;
