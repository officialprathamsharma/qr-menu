-- NomNom: push alerts for new orders and table requests. Run once in Supabase → SQL Editor, after orders.sql and
-- service-requests.sql, with the three values below filled in (never commit the filled copy). Safe to run again.
-- How it works: each dashboard device that turns on alerts saves its push subscription here. A trigger on every new
-- order / table request calls the send-push Edge Function (through pg_net), which sends the alert to that
-- restaurant's devices. Keys live in private.push_config, which the API can't read; only send-push reads them.

create extension if not exists pg_net with schema extensions;

-- 1. Devices that turned on alerts.
create table if not exists public.push_subscriptions (
  endpoint    text primary key,
  p256dh      text not null,
  auth        text not null,
  slug        text not null references public.menus (slug) on delete cascade,
  user_id     uuid references auth.users (id) on delete cascade default auth.uid(),
  user_agent  text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists push_subscriptions_slug on public.push_subscriptions (slug);
alter table public.push_subscriptions enable row level security;

drop policy if exists "own push subscriptions" on public.push_subscriptions;
create policy "own push subscriptions" on public.push_subscriptions
  for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid()
    and (slug in (select m.slug from public.menus m where m.owner_id = auth.uid()) or public.is_admin()));

-- 2. Private settings (not reachable through the API).
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
create table if not exists private.push_config (
  id            int primary key default 1 check (id = 1),
  function_url  text not null,
  anon_key      text not null,
  push_secret   text not null,
  vapid_public  text not null,
  vapid_private text not null
);
-- Belt and braces: the private schema isn't exposed by the API, and with RLS on and no policies nobody but the
-- table owner (the security definer functions below) can read it.
alter table private.push_config enable row level security;
insert into private.push_config (id, function_url, anon_key, push_secret, vapid_public, vapid_private)
values (1, 'https://fjdfzjslxxbqeavbbcvb.supabase.co/functions/v1/send-push',
        '<ANON KEY from assets/js/config.js>', '<RANDOM PUSH SECRET>', '<VAPID PUBLIC KEY>', '<VAPID PRIVATE KEY>')
on conflict (id) do update set function_url = excluded.function_url, anon_key = excluded.anon_key,
  push_secret = excluded.push_secret, vapid_public = excluded.vapid_public, vapid_private = excluded.vapid_private;

-- send-push reads the settings through this function, with the service role only.
create or replace function public.push_config()
returns jsonb
language plpgsql
security definer
set search_path = public, private
as $$
declare c private.push_config;
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception 'not allowed'; end if;
  select * into c from private.push_config where id = 1;
  return jsonb_build_object('push_secret', c.push_secret, 'vapid_public', c.vapid_public, 'vapid_private', c.vapid_private);
end $$;
revoke all on function public.push_config() from public, anon, authenticated;
grant execute on function public.push_config() to service_role;

-- 3. Triggers: a new order or table request calls send-push. A failure here never blocks the order.
create or replace function public.push_notify(p_slug text, p_title text, p_body text, p_tag text)
returns void
language plpgsql
security definer
set search_path = public, private, extensions
as $$
declare c private.push_config;
begin
  select * into c from private.push_config where id = 1;
  if c.function_url is null or not exists (select 1 from public.push_subscriptions where slug = p_slug) then return; end if;
  perform net.http_post(
    url := c.function_url,
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || c.anon_key,
                                  'x-push-secret', c.push_secret),
    body := jsonb_build_object('slug', p_slug, 'title', p_title, 'body', p_body, 'tag', p_tag));
exception when others then
  raise warning 'push_notify failed: %', sqlerrm;
end $$;
revoke all on function public.push_notify(text, text, text, text) from public, anon, authenticated;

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
    'New order #' || new.number || coalesce(' · Table ' || new.table_no, ''),
    left(coalesce(txt, ''), 140) || ' · ₹' || trim(to_char(new.subtotal, 'FM999999990.##')),
    new.id::text);
  return new;
end $$;
drop trigger if exists push_on_order on public.orders;
create trigger push_on_order after insert on public.orders for each row execute function public.push_on_order();

create or replace function public.push_on_service_request()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.push_notify(new.slug,
    'Table ' || new.table_no || ' needs you',
    case new.kind when 'bill' then 'Asks for the bill' when 'water' then 'Asks for water'
                  when 'cutlery' then 'Asks for cutlery' else 'Call waiter' end,
    new.id::text);
  return new;
end $$;
drop trigger if exists push_on_service_request on public.service_requests;
create trigger push_on_service_request after insert on public.service_requests
  for each row execute function public.push_on_service_request();
