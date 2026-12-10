-- NomNom: brands with several outlets, and branch managers.
-- Run once in Supabase → SQL Editor, after every other file in this folder (it replaces their owner checks).
-- Safe to run again. Plan: plans/multi-outlet.md
--
-- Model
--   brands            one row per brand that has (or asked for) more than one outlet. Its slug is the Instagram link:
--                     menu.heynomnom.in/?b=<brand slug>, which lists the brand's live outlets.
--   menus.brand_id    the outlet's brand (null = a single restaurant, as before)
--   menus.outlet_label the outlet's area, shown in the outlet list, e.g. 'Paschim Vihar'
--   menus.approval    'pending' = an owner added it and NomNom hasn't approved (and billed) it yet; guests can't open it
--   menu_members      branch managers: full control of their outlet's menu, orders and tables, nothing else
--
-- Who can do what
--   can_edit(slug)    super admin, the outlet's owner, the brand's owner, or a manager of that outlet
--   owns_outlet(slug) super admin, the outlet's owner or the brand's owner (managers, adding outlets, analytics)

-- 1. Tables ------------------------------------------------------------------------------------------
create table if not exists public.brands (
  id          uuid primary key default gen_random_uuid(),
  slug        text not null unique check (slug ~ '^[a-z0-9-]{2,60}$'),
  name        text not null,
  owner_id    uuid references auth.users (id) on delete set null,
  deal_note   text,     -- the negotiated bulk deal for this owner (super admin only)
  bulk_price  int,      -- monthly price in rupees for all outlets together, if agreed
  created_at  timestamptz not null default now()
);
alter table public.brands enable row level security;

alter table public.menus add column if not exists brand_id uuid references public.brands (id) on delete set null;
alter table public.menus add column if not exists outlet_label text;
alter table public.menus add column if not exists approval text not null default 'live';
do $$ begin
  alter table public.menus add constraint menus_approval_check check (approval in ('live', 'pending'));
exception when duplicate_object then null; end $$;
create index if not exists menus_brand on public.menus (brand_id);
-- menus had no creation time; outlets are listed in the order they were added.
alter table public.menus add column if not exists created_at timestamptz default now();
alter table public.menus add column if not exists created_order bigint generated always as identity;

create table if not exists public.menu_members (
  slug        text not null references public.menus (slug) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  role        text not null default 'manager' check (role = 'manager'),
  invited_by  uuid references auth.users (id) on delete set null,
  created_at  timestamptz not null default now(),
  primary key (slug, user_id)
);
create index if not exists menu_members_user on public.menu_members (user_id);
alter table public.menu_members enable row level security;

-- Brand-link visits (menu opens are still counted per outlet in menu_visits).
create table if not exists public.brand_visits (
  id          bigint generated always as identity primary key,
  brand_id    uuid not null references public.brands (id) on delete cascade,
  app         text,
  created_at  timestamptz not null default now()
);
create index if not exists brand_visits_brand_created on public.brand_visits (brand_id, created_at desc);
alter table public.brand_visits enable row level security;

-- Welcome links now also go to managers; each kind replaces only its own earlier links.
alter table public.welcome_links add column if not exists kind text not null default 'owner';

-- 2. Permission helpers ------------------------------------------------------------------------------
create or replace function public.owns_outlet(p_slug text) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_admin() or exists (
    select 1 from public.menus m left join public.brands b on b.id = m.brand_id
    where m.slug = p_slug and auth.uid() is not null and (m.owner_id = auth.uid() or b.owner_id = auth.uid()));
$$;
create or replace function public.can_edit(p_slug text) returns boolean
language sql stable security definer set search_path = public as $$
  select public.owns_outlet(p_slug)
      or exists (select 1 from public.menu_members mm where mm.slug = p_slug and mm.user_id = auth.uid());
$$;
revoke all on function public.owns_outlet(text) from public;
revoke all on function public.can_edit(text) from public;
grant execute on function public.owns_outlet(text) to anon, authenticated;
grant execute on function public.can_edit(text) to anon, authenticated;

-- 3. Policies: every "owner of this slug" check becomes can_edit(slug) --------------------------------
drop policy if exists "menus are public" on public.menus;
create policy "menus are public" on public.menus
  for select using ((not suspended and archived_at is null and approval = 'live') or public.can_edit(slug));

drop policy if exists "owners update their menu" on public.menus;
create policy "owners update their menu" on public.menus
  for update to authenticated using (public.can_edit(slug)) with check (public.can_edit(slug));

drop policy if exists "owners upload media" on storage.objects;
create policy "owners upload media" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'menu-media' and public.can_edit((storage.foldername(name))[1]));
drop policy if exists "owners update media" on storage.objects;
create policy "owners update media" on storage.objects
  for update to authenticated
  using (bucket_id = 'menu-media' and public.can_edit((storage.foldername(name))[1]));
drop policy if exists "owners delete media" on storage.objects;
create policy "owners delete media" on storage.objects
  for delete to authenticated
  using (bucket_id = 'menu-media' and public.can_edit((storage.foldername(name))[1]));
drop policy if exists "owners list media" on storage.objects;
create policy "owners list media" on storage.objects
  for select to authenticated
  using (bucket_id = 'menu-media' and public.can_edit((storage.foldername(name))[1]));

drop policy if exists "owners read orders" on public.orders;
create policy "owners read orders" on public.orders
  for select to authenticated using (public.can_edit(slug));
drop policy if exists "owners update orders" on public.orders;
create policy "owners update orders" on public.orders
  for update to authenticated using (public.can_edit(slug)) with check (public.can_edit(slug));

drop policy if exists "owners read service requests" on public.service_requests;
create policy "owners read service requests" on public.service_requests
  for select to authenticated using (public.can_edit(slug));
drop policy if exists "owners update service requests" on public.service_requests;
create policy "owners update service requests" on public.service_requests
  for update to authenticated using (public.can_edit(slug)) with check (public.can_edit(slug));

drop policy if exists "own push subscriptions" on public.push_subscriptions;
create policy "own push subscriptions" on public.push_subscriptions
  for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid() and public.can_edit(slug));

drop policy if exists "owners read visits" on public.menu_visits;
create policy "owners read visits" on public.menu_visits
  for select to authenticated using (public.can_edit(slug));

-- Brands: owners and managers see their brand; only super admins write directly (owners go through the functions).
drop policy if exists "brand members read brand" on public.brands;
create policy "brand members read brand" on public.brands
  for select to authenticated
  using (public.is_admin() or owner_id = auth.uid()
         or exists (select 1 from public.menus m where m.brand_id = brands.id and public.can_edit(m.slug)));
drop policy if exists "admins manage brands" on public.brands;
create policy "admins manage brands" on public.brands
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists "members read members" on public.menu_members;
create policy "members read members" on public.menu_members
  for select to authenticated using (user_id = auth.uid() or public.owns_outlet(slug));

drop policy if exists "owners read brand visits" on public.brand_visits;
create policy "owners read brand visits" on public.brand_visits
  for select to authenticated
  using (public.is_admin() or exists (select 1 from public.brands b where b.id = brand_id and b.owner_id = auth.uid()));

-- 4. Guards: managers and owners can't move outlets between brands or approve them --------------------
create or replace function public.menus_guard_outlet() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if public.is_admin() or coalesce(auth.role(), '') = 'service_role'
     or current_setting('nomnom.trusted', true) = 'on' then return new; end if;
  if new.owner_id is distinct from old.owner_id or new.brand_id is distinct from old.brand_id
     or new.approval is distinct from old.approval then
    raise exception 'Only NomNom can change an outlet''s owner, brand or approval.';
  end if;
  if new.outlet_label is distinct from old.outlet_label and not public.owns_outlet(old.slug) then
    raise exception 'Only the owner can rename an outlet.';
  end if;
  return new;
end $$;
drop trigger if exists menus_guard_outlet on public.menus;
create trigger menus_guard_outlet before update on public.menus
  for each row execute function public.menus_guard_outlet();

-- 5. A pending outlet is off for guests, exactly like a paused one ------------------------------------
create or replace function public.menu_suspended(p_slug text) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select suspended or archived_at is not null or approval = 'pending'
                   from public.menus where slug = p_slug), false);
$$;
revoke all on function public.menu_suspended(text) from public;
grant execute on function public.menu_suspended(text) to anon, authenticated;

create or replace function public.orders_block_suspended() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from public.menus where slug = new.slug
             and (suspended or archived_at is not null or approval = 'pending')) then
    raise exception 'This menu is not available right now. Please order with our staff.';
  end if;
  return new;
end $$;

create or replace function public.service_block_pending() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from public.menus where slug = new.slug and approval = 'pending') then
    raise exception 'Please ask our staff directly.';
  end if;
  return new;
end $$;
drop trigger if exists service_block_pending on public.service_requests;
create trigger service_block_pending before insert on public.service_requests
  for each row execute function public.service_block_pending();

-- 6. The dashboard's outlet list: every outlet this login can open -----------------------------------
create or replace function public.my_outlets()
returns table (slug text, name text, outlet_label text, role text, approval text, paused boolean,
               brand_id uuid, brand_slug text, brand_name text)
language sql stable security definer set search_path = public as $$
  select m.slug, coalesce(nullif(m.data->>'name', ''), m.slug), m.outlet_label,
         case when m.owner_id = auth.uid() or b.owner_id = auth.uid() then 'owner' else 'manager' end,
         m.approval, (m.suspended or m.archived_at is not null), b.id, b.slug, b.name
  from public.menus m
  left join public.brands b on b.id = m.brand_id
  where auth.uid() is not null
    and (m.owner_id = auth.uid() or b.owner_id = auth.uid()
         or exists (select 1 from public.menu_members mm where mm.slug = m.slug and mm.user_id = auth.uid()))
  order by coalesce(b.name, m.data->>'name', m.slug), m.created_order, m.slug;
$$;
revoke all on function public.my_outlets() from public;
grant execute on function public.my_outlets() to authenticated;

-- 7. Owner adds an outlet (stays pending until a super admin approves it) -----------------------------
--    p_from: an outlet the caller owns. A brand is created from it the first time.
--    p_copy: true = start with a copy of p_from's menu (prices, dishes, photos, settings); false = empty menu.
create or replace function public.request_outlet(p_from text, p_slug text, p_label text, p_copy boolean)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  src   public.menus;
  br    public.brands;
  lbl   text := left(nullif(trim(p_label), ''), 60);
  nslug text := lower(trim(p_slug));
  uemail text;
begin
  if auth.uid() is null or not public.owns_outlet(p_from) then raise exception 'Only the owner can add outlets.'; end if;
  if lbl is null then raise exception 'Enter the outlet''s area, e.g. Paschim Vihar.'; end if;
  if nslug !~ '^[a-z0-9-]{2,60}$' then raise exception 'The link name can use only a-z, 0-9 and dashes.'; end if;
  if exists (select 1 from public.menus where slug = nslug) or exists (select 1 from public.brands where slug = nslug and id is distinct from (select brand_id from public.menus where slug = p_from)) then
    raise exception 'That link name is taken. Try another.';
  end if;
  select * into src from public.menus where slug = p_from for update;
  perform set_config('nomnom.trusted', 'on', true); -- lets this function set brand_id past menus_guard_outlet
  if src.brand_id is null then
    if exists (select 1 from public.brands where slug = src.slug) then raise exception 'That brand link is taken.'; end if;
    insert into public.brands (slug, name, owner_id)
    values (src.slug, coalesce(nullif(src.data->>'name', ''), src.slug), coalesce(src.owner_id, auth.uid()))
    returning * into br;
    update public.menus set brand_id = br.id where slug = src.slug;
  else
    select * into br from public.brands where id = src.brand_id;
  end if;
  insert into public.menus (slug, owner_id, brand_id, outlet_label, approval, data, created_at)
  values (nslug, br.owner_id, br.id, lbl, 'pending',
          case when p_copy and src.data <> '{}'::jsonb then src.data || jsonb_build_object('id', nslug) else '{}'::jsonb end,
          now());
  select email into uemail from auth.users where id = auth.uid();
  insert into public.partners (slug, name, owner_email, owner_phone, city, notes, venue_type)
  select nslug, br.name || ' · ' || lbl, coalesce(p.owner_email, uemail), p.owner_phone, p.city,
         'Outlet added by the owner on ' || to_char(now() at time zone 'Asia/Kolkata', 'DD Mon YYYY') || '. Waiting for approval.',
         p.venue_type
  from (select 1) one left join public.partners p on p.slug = p_from
  on conflict (slug) do nothing;
  perform set_config('nomnom.trusted', 'off', true);
  return jsonb_build_object('slug', nslug, 'brand_slug', br.slug, 'approval', 'pending');
end $$;
revoke all on function public.request_outlet(text, text, text, boolean) from public;
grant execute on function public.request_outlet(text, text, text, boolean) to authenticated;

-- Owner renames an outlet's area or the brand link name.
create or replace function public.set_outlet_label(p_slug text, p_label text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.owns_outlet(p_slug) then raise exception 'Only the owner can rename an outlet.'; end if;
  update public.menus set outlet_label = left(nullif(trim(p_label), ''), 60) where slug = p_slug;
end $$;
revoke all on function public.set_outlet_label(text, text) from public;
grant execute on function public.set_outlet_label(text, text) to authenticated;

-- 8. Managers: list and remove (inviting goes through the invite-manager Edge Function) ----------------
create or replace function public.outlet_managers(p_slug text)
returns table (user_id uuid, email text, joined boolean, created_at timestamptz)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.owns_outlet(p_slug) then raise exception 'Only the owner can see managers.'; end if;
  return query
  select mm.user_id, u.email::text, u.last_sign_in_at is not null and u.email_confirmed_at is not null, mm.created_at
  from public.menu_members mm join auth.users u on u.id = mm.user_id
  where mm.slug = p_slug order by mm.created_at;
end $$;
revoke all on function public.outlet_managers(text) from public;
grant execute on function public.outlet_managers(text) to authenticated;

create or replace function public.remove_manager(p_slug text, p_user uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.owns_outlet(p_slug) then raise exception 'Only the owner can remove managers.'; end if;
  delete from public.menu_members where slug = p_slug and user_id = p_user;
  delete from public.push_subscriptions where slug = p_slug and user_id = p_user;
  delete from public.welcome_links where slug = p_slug and user_id = p_user and kind = 'manager';
end $$;
revoke all on function public.remove_manager(text, uuid) from public;
grant execute on function public.remove_manager(text, uuid) to authenticated;

-- 9. Media still used by the brand's other outlets (copied outlets share photo and video files) ----------
create or replace function public.brand_media_refs(p_slug text) returns text
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.can_edit(p_slug) then return ''; end if;
  return coalesce((select string_agg(o.data::text, ' ') from public.menus m join public.menus o
                   on o.brand_id = m.brand_id and o.slug <> m.slug where m.slug = p_slug), '');
end $$;
revoke all on function public.brand_media_refs(text) from public;
grant execute on function public.brand_media_refs(text) to authenticated;

-- 10. Guests: the brand link -----------------------------------------------------------------------------
create or replace function public.brand_outlets(p_brand text)
returns jsonb
language sql stable security definer set search_path = public as $$
  select case when b.id is null then null else jsonb_build_object(
    'slug', b.slug, 'name', b.name,
    'logo', (select m.data->>'logo' from public.menus m where m.brand_id = b.id and coalesce(m.data->>'logo', '') <> ''
             order by m.created_order limit 1),
    'theme', (select m.data->'theme' from public.menus m where m.brand_id = b.id and m.data ? 'theme' order by m.created_order limit 1),
    'outlets', coalesce((select jsonb_agg(jsonb_build_object('slug', m.slug, 'label', coalesce(m.outlet_label, m.data->>'tagline', ''),
                                                       'name', coalesce(nullif(m.data->>'name', ''), b.name))
                                    order by m.created_order)
                         from public.menus m
                         where m.brand_id = b.id and m.approval = 'live' and not m.suspended and m.archived_at is null
                           and m.data <> '{}'::jsonb), '[]'::jsonb)) end
  from (select 1) one left join public.brands b on b.slug = lower(p_brand);
$$;
revoke all on function public.brand_outlets(text) from public;
grant execute on function public.brand_outlets(text) to anon, authenticated;

create or replace function public.log_brand_visit(p_brand text, p_app text default null) returns void
language plpgsql security definer set search_path = public as $$
declare bid uuid;
begin
  select id into bid from public.brands where slug = lower(p_brand);
  if bid is null then return; end if;
  -- At most 2,000 counted visits per brand per hour, so a script can't flood the table.
  if (select count(*) from public.brand_visits where brand_id = bid and created_at > now() - interval '1 hour') >= 2000 then return; end if;
  insert into public.brand_visits (brand_id, app) values (bid, nullif(left(p_app, 20), ''));
end $$;
revoke all on function public.log_brand_visit(text, text) from public;
grant execute on function public.log_brand_visit(text, text) to anon, authenticated;

-- 11. Owner's combined view: last N days per outlet ---------------------------------------------------------
create or replace function public.brand_stats(p_slug text, p_days int default 30)
returns table (slug text, name text, outlet_label text, approval text, scans int, link_opens int,
               orders int, revenue numeric, paid numeric, brand_visits int)
language plpgsql stable security definer set search_path = public as $$
declare
  since timestamptz := now() - make_interval(days => greatest(1, least(coalesce(p_days, 30), 365)));
  bid uuid;
begin
  if not public.owns_outlet(p_slug) then raise exception 'Only the owner can see brand totals.'; end if;
  select brand_id into bid from public.menus where menus.slug = p_slug;
  return query
  select m.slug, coalesce(nullif(m.data->>'name', ''), m.slug), m.outlet_label, m.approval,
         (select count(*)::int from public.menu_visits v where v.slug = m.slug and v.created_at >= since and v.kind = 'qr'),
         (select count(*)::int from public.menu_visits v where v.slug = m.slug and v.created_at >= since and v.kind = 'link'),
         (select count(*)::int from public.orders o where o.slug = m.slug and o.created_at >= since and o.status <> 'cancelled'),
         (select coalesce(sum(o.subtotal), 0) from public.orders o where o.slug = m.slug and o.created_at >= since and o.status <> 'cancelled'),
         (select coalesce(sum(o.subtotal), 0) from public.orders o where o.slug = m.slug and o.created_at >= since and o.pay = 'paid'),
         (select count(*)::int from public.brand_visits bv where bid is not null and bv.brand_id = bid and bv.created_at >= since)
  from public.menus m
  where (bid is not null and m.brand_id = bid) or (bid is null and m.slug = p_slug)
  order by m.created_order;
end $$;
revoke all on function public.brand_stats(text, int) from public;
grant execute on function public.brand_stats(text, int) to authenticated;

-- 12. Super admin: approve, move, and the Partners panel ---------------------------------------------------
create or replace function public.admin_set_outlet(p_slug text, p_approval text default null, p_brand_slug text default null,
                                                   p_label text default null)
returns void
language plpgsql security definer set search_path = public as $$
declare bid uuid;
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  if p_approval is not null then update public.menus set approval = p_approval where slug = p_slug; end if;
  if p_label is not null then update public.menus set outlet_label = nullif(trim(p_label), '') where slug = p_slug; end if;
  if p_brand_slug is not null then
    if p_brand_slug = '' then update public.menus set brand_id = null where slug = p_slug;
    else
      select id into bid from public.brands where slug = lower(p_brand_slug);
      if bid is null then raise exception 'No brand with that link name.'; end if;
      update public.menus m set brand_id = bid, owner_id = coalesce((select owner_id from public.brands where id = bid), m.owner_id)
      where m.slug = p_slug;
    end if;
  end if;
end $$;
revoke all on function public.admin_set_outlet(text, text, text, text) from public;
grant execute on function public.admin_set_outlet(text, text, text, text) to authenticated;

drop function if exists public.admin_partners();
create function public.admin_partners()
returns table (
  slug text, name text, owner_email text, owner_phone text, city text, notes text,
  owner_linked boolean, owner_last_sign_in timestamptz, invited_at timestamptz,
  items int, videos int, photos int, ordering boolean, published boolean,
  updated_at timestamptz, created_at timestamptz, suspended boolean, archived_at timestamptz,
  approval text, outlet_label text, brand_id uuid, brand_slug text, brand_name text,
  brand_deal_note text, brand_bulk_price int, managers int
)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  return query
  select m.slug,
         coalesce(p.name, m.data->>'name', m.slug),
         coalesce(p.owner_email, u.email::text),
         p.owner_phone, p.city, p.notes,
         m.owner_id is not null,
         case when u.email_confirmed_at is not null then u.last_sign_in_at end,
         p.invited_at,
         coalesce(jsonb_array_length(m.data->'dishes'), 0),
         (select count(*)::int from jsonb_array_elements(coalesce(m.data->'dishes', '[]')) d where coalesce(d->>'video', '') <> ''),
         (select count(*)::int from jsonb_array_elements(coalesce(m.data->'dishes', '[]')) d where coalesce(d->>'image', '') <> ''),
         coalesce((m.data->'ordering'->>'enabled')::boolean, false),
         m.data <> '{}'::jsonb,
         m.updated_at,
         coalesce(p.created_at, m.created_at),
         m.suspended,
         m.archived_at,
         m.approval, m.outlet_label, b.id, b.slug, b.name, b.deal_note, b.bulk_price,
         (select count(*)::int from public.menu_members mm where mm.slug = m.slug)
  from public.menus m
  left join public.partners p on p.slug = m.slug
  left join public.brands b on b.id = m.brand_id
  left join auth.users u on u.id = m.owner_id
  order by coalesce(p.created_at, m.created_at, m.updated_at) desc;
end $$;
revoke all on function public.admin_partners() from public;
grant execute on function public.admin_partners() to authenticated;

select 'outlets ok' as result;
