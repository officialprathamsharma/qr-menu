-- NomNom: the guest's name and phone on table orders. Run once in Supabase → SQL Editor, after sizes.sql. Safe to run again.
-- The cart asks for them (remembered on the guest's phone), so staff know who ordered and can call if something's wrong.
-- place_order() gains p_name and p_phone (both optional, so a phone still running the old page can order); the phone is
-- stored as 10 digits.
alter table public.orders add column if not exists guest_name text;
alter table public.orders add column if not exists guest_phone text;

-- The old 4-argument version goes, so there is one place_order() for the API to call.
drop function if exists public.place_order(text, text, jsonb, text);
create or replace function public.place_order(p_slug text, p_table text, p_items jsonb, p_note text default null,
  p_name text default null, p_phone text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  m      jsonb;
  d      jsonb;
  sz     jsonb;
  it     jsonb;
  lines  jsonb := '[]'::jsonb;
  total  numeric := 0;
  price  numeric;
  nm     text;
  q      int;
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
    q := least(greatest(coalesce((it ->> 'qty')::int, 0), 0), 20);
    continue when q = 0;
    select x into d from jsonb_array_elements(m -> 'dishes') x where x ->> 'id' = it ->> 'id' limit 1;
    if d is null then raise exception 'An item in your order is no longer on the menu. Please refresh.'; end if;
    if (d ->> 'available') = 'false' then raise exception '% is sold out right now.', d ->> 'name'; end if;
    price := coalesce((d ->> 'price')::numeric, 0);
    nm := d ->> 'name';
    sz := null;
    if jsonb_typeof(d -> 'sizes') = 'array' and jsonb_array_length(d -> 'sizes') > 0 then
      select x into sz from jsonb_array_elements(d -> 'sizes') x where x ->> 'label' = it ->> 'size' limit 1;
      if sz is null then raise exception 'Please choose a size for %.', d ->> 'name'; end if;
      if (sz ->> 'available') = 'false' then raise exception '% (%) is sold out right now.', d ->> 'name', sz ->> 'label'; end if;
      price := coalesce((sz ->> 'price')::numeric, 0);
      nm := (d ->> 'name') || ' (' || (sz ->> 'label') || ')';
    end if;
    lines := lines || jsonb_build_array(jsonb_build_object(
      'id', d ->> 'id', 'name', nm, 'qty', q, 'price', price,
      'category', d ->> 'category', 'video', coalesce(d ->> 'video', '') <> '')
      || case when sz is null then '{}'::jsonb else jsonb_build_object('size', sz ->> 'label') end);
    total := total + q * price;
  end loop;
  if jsonb_array_length(lines) = 0 then raise exception 'Your order is empty.'; end if;

  -- Simple abuse guard: at most 6 orders per table every 10 minutes.
  if (select count(*) from public.orders
      where slug = p_slug and table_no is not distinct from tbl and created_at > now() - interval '10 minutes') >= 6 then
    raise exception 'Too many orders from this table. Please ask our staff.';
  end if;

  perform pg_advisory_xact_lock(hashtext('orders:' || p_slug));
  select coalesce(max(number), 0) + 1 into n from public.orders where slug = p_slug and created_at >= day0;

  insert into public.orders (slug, number, table_no, items, note, subtotal, guest_name, guest_phone)
  values (p_slug, n, tbl, lines, left(nullif(trim(p_note), ''), 300), total, gname, gphone)
  returning * into o;

  return jsonb_build_object('id', o.id, 'number', o.number, 'total', o.subtotal, 'items', o.items);
end $$;

revoke all on function public.place_order(text, text, jsonb, text, text, text) from public;
grant execute on function public.place_order(text, text, jsonb, text, text, text) to anon, authenticated;

select 'guest details ok' as result;
