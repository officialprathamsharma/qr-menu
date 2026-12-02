-- NomNom: table service requests (call waiter, ask for the bill, water, cutlery). Run once in Supabase → SQL Editor,
-- after orders.sql. Safe to run again.
-- Guests never write to the table directly: they call request_service(), which checks the menu is live, ignores a
-- repeat of the same open request, and limits each table to 12 requests every 10 minutes. Owners read and close their
-- own restaurant's requests (RLS) and get them live through Supabase Realtime, like orders.

create table if not exists public.service_requests (
  id          uuid primary key default gen_random_uuid(),
  slug        text not null references public.menus (slug) on delete cascade,
  table_no    text not null,
  kind        text not null check (kind in ('waiter', 'bill', 'water', 'cutlery')),
  status      text not null default 'new' check (status in ('new', 'done')),
  created_at  timestamptz not null default now(),
  done_at     timestamptz
);
create index if not exists service_requests_slug_created on public.service_requests (slug, created_at desc);

alter table public.service_requests enable row level security;

drop policy if exists "owners read service requests" on public.service_requests;
create policy "owners read service requests" on public.service_requests
  for select to authenticated
  using (slug in (select m.slug from public.menus m where m.owner_id = auth.uid()) or public.is_admin());

drop policy if exists "owners update service requests" on public.service_requests;
create policy "owners update service requests" on public.service_requests
  for update to authenticated
  using (slug in (select m.slug from public.menus m where m.owner_id = auth.uid()) or public.is_admin())
  with check (slug in (select m.slug from public.menus m where m.owner_id = auth.uid()) or public.is_admin());

do $$ begin
  alter publication supabase_realtime add table public.service_requests;
exception when duplicate_object then null; end $$;

create or replace function public.request_service(p_slug text, p_table text, p_kind text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  tbl  text := left(nullif(trim(p_table), ''), 12);
  mn   public.menus;
  r    public.service_requests;
begin
  if tbl is null then raise exception 'Scan the code on your table to call the staff.'; end if;
  if p_kind not in ('waiter', 'bill', 'water', 'cutlery') then raise exception 'Unknown request.'; end if;
  select * into mn from public.menus where slug = p_slug;
  if mn.slug is null or mn.suspended or mn.archived_at is not null then
    raise exception 'This menu is not available right now.';
  end if;
  if coalesce((mn.data -> 'service' ->> 'enabled')::boolean, true) is not true then
    raise exception 'Please ask our staff directly.';
  end if;

  -- The same open request from the same table is not repeated, just returned.
  select * into r from public.service_requests
   where slug = p_slug and table_no = tbl and kind = p_kind and status = 'new' and created_at > now() - interval '30 minutes'
   order by created_at desc limit 1;
  if r.id is not null then return jsonb_build_object('id', r.id, 'repeat', true); end if;

  if (select count(*) from public.service_requests
      where slug = p_slug and table_no = tbl and created_at > now() - interval '10 minutes') >= 12 then
    raise exception 'Too many requests from this table. Please ask our staff.';
  end if;

  insert into public.service_requests (slug, table_no, kind) values (p_slug, tbl, p_kind) returning * into r;
  return jsonb_build_object('id', r.id, 'repeat', false);
end $$;

revoke all on function public.request_service(text, text, text) from public;
grant execute on function public.request_service(text, text, text) to anon, authenticated;
