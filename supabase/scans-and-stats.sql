-- NomNom: menu opens (QR scans vs shared links) per restaurant, and the super admin's NomNom-wide stats.
-- Run once in Supabase → SQL Editor, after admin.sql and extras-and-whatsapp-orders.sql. Safe to run again.
--
-- Every time a guest opens a menu, the page calls log_visit():
--   kind 'qr'   = opened from a printed QR code: a table/room card, or the restaurant's main QR / plain menu link
--   kind 'link' = opened from a shared link: the dashboard's share link (&s=link), or inside Instagram / Facebook
-- A phone that reloads the page is counted once per 30 minutes (the page remembers it), so these are close to
-- "visits", not page loads. Owners read their own restaurant's rows; super admins read all.

-- How each partner takes orders (Partners → Details): restaurant, hotel, hotel_restaurant or delivery.
-- Copied into the menu as data.venueType when it's set or the menu is published.
alter table public.partners add column if not exists venue_type text;

create table if not exists public.menu_visits (
  id         bigint generated always as identity primary key,
  slug       text not null references public.menus (slug) on delete cascade,
  kind       text not null check (kind in ('qr', 'link')),
  place      text,  -- the table or room on the QR code, e.g. '7' or 'room-104'
  app        text,  -- where a link was opened: instagram, whatsapp, facebook, or null
  created_at timestamptz not null default now()
);
create index if not exists menu_visits_slug_created on public.menu_visits (slug, created_at desc);
create index if not exists menu_visits_created on public.menu_visits (created_at);

alter table public.menu_visits enable row level security;
drop policy if exists "owners read visits" on public.menu_visits;
create policy "owners read visits" on public.menu_visits
  for select to authenticated
  using (slug in (select m.slug from public.menus m where m.owner_id = auth.uid()));
drop policy if exists "admins read visits" on public.menu_visits;
create policy "admins read visits" on public.menu_visits
  for select to authenticated using (public.is_admin());

create or replace function public.log_visit(p_slug text, p_kind text, p_place text default null, p_app text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_kind not in ('qr', 'link') or not exists (select 1 from public.menus where slug = p_slug) then return; end if;
  -- Abuse guard: at most 20,000 opens per restaurant per day are recorded.
  if (select count(*) from public.menu_visits where slug = p_slug and created_at > now() - interval '1 day') >= 20000 then return; end if;
  insert into public.menu_visits (slug, kind, place, app)
  values (p_slug, p_kind, left(nullif(regexp_replace(coalesce(p_place, ''), '[^\w-]', '', 'g'), ''), 12),
          case when p_app in ('instagram', 'whatsapp', 'facebook') then p_app end);
end $$;
revoke all on function public.log_visit(text, text, text, text) from public;
grant execute on function public.log_visit(text, text, text, text) to anon, authenticated;

-- NomNom-wide numbers for the super admin's Analytics page, for one period (IST days).
create or replace function public.admin_stats(p_from timestamptz, p_to timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare res jsonb;
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  with v as (
    select slug, kind, app, created_at from public.menu_visits where created_at >= p_from and created_at < p_to
  ), o as (
    select slug, subtotal, created_at, status,
      case when source = 'whatsapp' then 'whatsapp' when table_no ilike 'room%' then 'room' else 'table' end as kind
    from public.orders where created_at >= p_from and created_at < p_to
  ), per as (
    select m.slug,
      (select count(*) from v where v.slug = m.slug and v.kind = 'qr') as scans,
      (select count(*) from v where v.slug = m.slug and v.kind = 'link') as links,
      (select count(*) from o where o.slug = m.slug and o.status <> 'cancelled') as orders,
      (select coalesce(sum(subtotal), 0) from o where o.slug = m.slug and o.status <> 'cancelled') as revenue,
      (select count(*) from o where o.slug = m.slug and o.status <> 'cancelled' and o.kind = 'table') as table_orders,
      (select count(*) from o where o.slug = m.slug and o.status <> 'cancelled' and o.kind = 'room') as room_orders,
      (select count(*) from o where o.slug = m.slug and o.status <> 'cancelled' and o.kind = 'whatsapp') as wa_orders,
      (select max(created_at) from public.orders x where x.slug = m.slug) as last_order,
      (select max(created_at) from public.menu_visits x where x.slug = m.slug) as last_visit
    from public.menus m
  ), days as (
    select to_char(d, 'YYYY-MM-DD') as day from generate_series(
      date_trunc('day', p_from at time zone 'Asia/Kolkata'), date_trunc('day', (p_to - interval '1 second') at time zone 'Asia/Kolkata'), interval '1 day') d
  )
  select jsonb_build_object(
    'per', coalesce((select jsonb_agg(to_jsonb(per)) from per), '[]'::jsonb),
    'daily', coalesce((select jsonb_agg(jsonb_build_object(
        'day', days.day,
        'scans', (select count(*) from v where v.kind = 'qr' and to_char(v.created_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') = days.day),
        'links', (select count(*) from v where v.kind = 'link' and to_char(v.created_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') = days.day),
        'orders', (select count(*) from o where o.status <> 'cancelled' and to_char(o.created_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') = days.day),
        'revenue', (select coalesce(sum(subtotal), 0) from o where o.status <> 'cancelled' and to_char(o.created_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') = days.day)
      ) order by days.day) from days), '[]'::jsonb),
    'apps', coalesce((select jsonb_object_agg(coalesce(app, 'other'), n) from (select app, count(*) n from v where kind = 'link' group by app) a), '{}'::jsonb),
    'cancelled', (select count(*) from o where status = 'cancelled')
  ) into res;
  return res;
end $$;
revoke all on function public.admin_stats(timestamptz, timestamptz) from public;
grant execute on function public.admin_stats(timestamptz, timestamptz) to authenticated;

select 'scans and stats ok' as result;
