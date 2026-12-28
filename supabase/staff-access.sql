-- NomNom: limited dashboard access for staff. Run once in Supabase → SQL Editor, after outlets.sql. Safe to run again.
-- Owners invite people from the Staff tab and tick what each one may do. The rules are enforced here, not only on screen:
--   orders    see orders and table calls, move them along, mark them paid
--   soldout   mark items sold out or available (through set_sold_out(), nothing else on the menu)
--   items     add and edit items, prices and photos            (includes soldout)
--   settings  categories, branding, tables & QR, ordering      (includes items)
--   bills     make, print and cancel bills
--   insights  sales, visits and past orders
-- Owners and NomNom can do everything. Only they can invite people, manage outlets, fill in the GST details, or change
-- the UPI ID that guests pay to.

-- People who already had access keep all of it; anyone added from now on starts with the least and is then given the
-- access the owner ticked (so a failed step never leaves someone with too much).
alter table public.menu_members add column if not exists perms text[];
update public.menu_members set perms = '{orders,soldout,items,settings,bills,insights}' where perms is null;
alter table public.menu_members alter column perms set default '{orders,soldout}';
alter table public.menu_members alter column perms set not null;
alter table public.menu_members add column if not exists person text; -- the name the owner gave them, e.g. "Ravi, counter"
do $$ begin
  alter table public.menu_members add constraint menu_members_perms_check
    check (perms <@ array['orders', 'soldout', 'items', 'settings', 'bills', 'insights'] and cardinality(perms) > 0);
exception when duplicate_object then null; end $$;

create or replace function public.can_do(p_slug text, p_perm text) returns boolean
language sql stable security definer set search_path = public as $$
  select public.owns_outlet(p_slug) or exists (
    select 1 from public.menu_members mm where mm.slug = p_slug and mm.user_id = auth.uid()
      and (p_perm = any (mm.perms)
           or (p_perm = 'soldout' and mm.perms && array['items', 'settings'])
           or (p_perm = 'items' and 'settings' = any (mm.perms))));
$$;
revoke all on function public.can_do(text, text) from public;
grant execute on function public.can_do(text, text) to anon, authenticated;

-- Policies: each table asks for the matching access. (can_edit(), "any member", still lets staff open their own menu.)
drop policy if exists "owners update their menu" on public.menus;
create policy "owners update their menu" on public.menus
  for update to authenticated using (public.can_do(slug, 'items')) with check (public.can_do(slug, 'items'));

drop policy if exists "owners upload media" on storage.objects;
create policy "owners upload media" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'menu-media' and public.can_do((storage.foldername(name))[1], 'items'));
drop policy if exists "owners update media" on storage.objects;
create policy "owners update media" on storage.objects
  for update to authenticated
  using (bucket_id = 'menu-media' and public.can_do((storage.foldername(name))[1], 'items'));
drop policy if exists "owners delete media" on storage.objects;
create policy "owners delete media" on storage.objects
  for delete to authenticated
  using (bucket_id = 'menu-media' and public.can_do((storage.foldername(name))[1], 'items'));

drop policy if exists "owners read orders" on public.orders;
create policy "owners read orders" on public.orders
  for select to authenticated
  using (public.can_do(slug, 'orders') or public.can_do(slug, 'bills') or public.can_do(slug, 'insights'));
drop policy if exists "owners update orders" on public.orders;
create policy "owners update orders" on public.orders
  for update to authenticated using (public.can_do(slug, 'orders')) with check (public.can_do(slug, 'orders'));

drop policy if exists "owners read service requests" on public.service_requests;
create policy "owners read service requests" on public.service_requests
  for select to authenticated using (public.can_do(slug, 'orders'));
drop policy if exists "owners update service requests" on public.service_requests;
create policy "owners update service requests" on public.service_requests
  for update to authenticated using (public.can_do(slug, 'orders')) with check (public.can_do(slug, 'orders'));

drop policy if exists "own push subscriptions" on public.push_subscriptions;
create policy "own push subscriptions" on public.push_subscriptions
  for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid() and public.can_do(slug, 'orders'));

drop policy if exists "owners read visits" on public.menu_visits;
create policy "owners read visits" on public.menu_visits
  for select to authenticated using (public.can_do(slug, 'insights'));

-- The menu is one document, so what a staff member may change inside it is checked here.
create or replace function public.menus_guard_staff() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.data is not distinct from old.data then return new; end if;
  if coalesce(auth.role(), '') = 'service_role' or auth.uid() is null
     or current_setting('nomnom.trusted', true) = 'on' or public.owns_outlet(old.slug) then return new; end if;
  if not public.can_do(old.slug, 'settings')
     and (new.data - 'dishes' - 'extras') is distinct from (old.data - 'dishes' - 'extras') then
    raise exception 'Your login can change items only. Ask the owner for more access.';
  end if;
  if (new.data #> '{payments}') is distinct from (old.data #> '{payments}')
     or (new.data #> '{whatsappOrdering,upi}') is distinct from (old.data #> '{whatsappOrdering,upi}')
     or (new.data #> '{whatsappOrdering,qr}') is distinct from (old.data #> '{whatsappOrdering,qr}') then
    raise exception 'Only the owner can change the UPI ID that guests pay to.';
  end if;
  return new;
end $$;
drop trigger if exists menus_guard_staff on public.menus;
create trigger menus_guard_staff before update on public.menus
  for each row execute function public.menus_guard_staff();

-- Sold out / available, saved at once and only for that item (or one of its sizes).
create or replace function public.set_sold_out(p_slug text, p_dish text, p_available boolean, p_size text default null)
returns void
language plpgsql security definer set search_path = public as $$
declare m jsonb;
begin
  if not public.can_do(p_slug, 'soldout') then raise exception 'Your login can''t change this. Ask the owner for access.'; end if;
  select data into m from public.menus where slug = p_slug for update;
  if not exists (select 1 from jsonb_array_elements(coalesce(m -> 'dishes', '[]')) d where d ->> 'id' = p_dish) then
    raise exception 'That item is no longer on the menu. Refresh the page.';
  end if;
  perform set_config('nomnom.trusted', 'on', true);
  update public.menus set updated_at = now(), data = jsonb_set(m, '{dishes}', (
    select jsonb_agg(case
      when d ->> 'id' is distinct from p_dish or (p_size is not null and jsonb_typeof(d -> 'sizes') is distinct from 'array') then d
      when p_size is null then d || jsonb_build_object('available', p_available)
      else jsonb_set(d, '{sizes}', coalesce((select jsonb_agg(case when s ->> 'label' = p_size then s || jsonb_build_object('available', p_available) else s end order by k)
                                             from jsonb_array_elements(d -> 'sizes') with ordinality y(s, k)), '[]'::jsonb))
      end order by n)
    from jsonb_array_elements(m -> 'dishes') with ordinality x(d, n)))
  where slug = p_slug;
  perform set_config('nomnom.trusted', 'off', true);
end $$;
revoke all on function public.set_sold_out(text, text, boolean, text) from public;
grant execute on function public.set_sold_out(text, text, boolean, text) to authenticated;

-- The dashboard's outlet list now says what this login may do in each outlet (null = everything).
drop function if exists public.my_outlets();
create function public.my_outlets()
returns table (slug text, name text, outlet_label text, role text, approval text, paused boolean,
               brand_id uuid, brand_slug text, brand_name text, perms text[])
language sql stable security definer set search_path = public as $$
  select m.slug, coalesce(nullif(m.data->>'name', ''), m.slug), m.outlet_label,
         case when m.owner_id = auth.uid() or b.owner_id = auth.uid() then 'owner' else 'manager' end,
         m.approval, (m.suspended or m.archived_at is not null), b.id, b.slug, b.name,
         case when m.owner_id = auth.uid() or b.owner_id = auth.uid() then null else mm.perms end
  from public.menus m
  left join public.brands b on b.id = m.brand_id
  left join public.menu_members mm on mm.slug = m.slug and mm.user_id = auth.uid()
  where auth.uid() is not null
    and (m.owner_id = auth.uid() or b.owner_id = auth.uid() or mm.user_id is not null)
  order by coalesce(b.name, m.data->>'name', m.slug), m.created_order, m.slug;
$$;
revoke all on function public.my_outlets() from public;
grant execute on function public.my_outlets() to authenticated;

drop function if exists public.outlet_managers(text);
create function public.outlet_managers(p_slug text)
returns table (user_id uuid, email text, joined boolean, created_at timestamptz, perms text[], person text)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.owns_outlet(p_slug) then raise exception 'Only the owner can see staff.'; end if;
  return query
  select mm.user_id, u.email::text, u.last_sign_in_at is not null and u.email_confirmed_at is not null, mm.created_at, mm.perms, mm.person
  from public.menu_members mm join auth.users u on u.id = mm.user_id
  where mm.slug = p_slug order by mm.created_at;
end $$;
revoke all on function public.outlet_managers(text) from public;
grant execute on function public.outlet_managers(text) to authenticated;

-- Owner sets what someone may do (after invite-manager has added them, or any time later).
create or replace function public.set_member_access(p_slug text, p_email text, p_perms text[], p_person text default null)
returns void
language plpgsql security definer set search_path = public as $$
declare uid uuid;
begin
  if not public.owns_outlet(p_slug) then raise exception 'Only the owner can change access.'; end if;
  if coalesce(cardinality(p_perms), 0) = 0 then raise exception 'Tick at least one thing they can do.'; end if;
  select mm.user_id into uid from public.menu_members mm join auth.users u on u.id = mm.user_id
  where mm.slug = p_slug and lower(u.email) = lower(trim(p_email));
  if uid is null then raise exception 'That person isn''t on your staff list.'; end if;
  update public.menu_members set perms = (select array_agg(distinct x) from unnest(p_perms) x),
         person = left(nullif(trim(p_person), ''), 60)
  where slug = p_slug and user_id = uid;
  -- Someone who can't see orders stops getting order alerts on their phone.
  if not ('orders' = any (p_perms)) then delete from public.push_subscriptions where slug = p_slug and user_id = uid; end if;
end $$;
revoke all on function public.set_member_access(text, text, text[], text) from public;
grant execute on function public.set_member_access(text, text, text[], text) to authenticated;

select 'staff access ok' as result;
