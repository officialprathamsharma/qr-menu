-- NomNom: orders without a table or room number (takeaway, counter, the restaurant's main QR). Run once in
-- Supabase → SQL Editor, after extras-and-whatsapp-orders.sql. Safe to run again.
-- place_order() already took an empty table, but every such order shared one "6 orders per table" limit, so a busy
-- counter would have been blocked. Orders without a table now need the guest's name (so staff can call it out) and
-- are limited per phone number instead.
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
  if tbl is null and gname is null then raise exception 'Please enter your name, so we can call you when it''s ready.'; end if;
  if tbl is null and gphone is null then raise exception 'Please enter a 10-digit phone number.'; end if;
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
  -- Simple abuse guards, every 10 minutes: 6 orders per table; without a table, 5 per phone and 60 in all.
  if tbl is not null then
    if (select count(*) from public.orders
        where slug = p_slug and table_no = tbl and created_at > now() - interval '10 minutes') >= 6 then
      raise exception 'Too many orders from this table. Please ask our staff.';
    end if;
  elsif (select count(*) from public.orders where slug = p_slug and table_no is null and source = 'table'
         and guest_phone = gphone and created_at > now() - interval '10 minutes') >= 5
     or (select count(*) from public.orders where slug = p_slug and table_no is null and source = 'table'
         and created_at > now() - interval '10 minutes') >= 60 then
    raise exception 'Too many orders right now. Please order with our staff.';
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

-- The phone alert says where the order is from: "Table 7", "Room 104", "Patio 1", or "Takeaway · Riya".
create or replace function public.push_on_order()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  txt text;
  pl  text;
begin
  select string_agg((i ->> 'qty') || ' × ' || (i ->> 'name'), ', ') into txt from jsonb_array_elements(new.items) i;
  pl := case
    when new.source = 'whatsapp' then 'WhatsApp delivery'
    when new.table_no is null then 'Takeaway' || coalesce(' · ' || new.guest_name, '')
    when new.table_no ~* '^room' then 'Room ' || regexp_replace(new.table_no, '^room[\s-]*', '', 'i')
    when new.table_no ~ '^\d+$' then 'Table ' || new.table_no
    else new.table_no end;
  perform public.push_notify(new.slug, 'New order #' || new.number || ' · ' || pl,
    left(coalesce(txt, ''), 140) || ' · ₹' || trim(to_char(new.subtotal, 'FM999999990.##')),
    new.id::text);
  return new;
end $$;

select 'takeaway orders ok' as result;
