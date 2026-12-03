-- NomNom: demo and pilot requests from the heynomnom.in contact forms. Run once in Supabase → SQL Editor.
-- Safe to run again.
-- Visitors never touch the table directly: the form calls request_demo(), which trims and checks the fields and
-- limits how many requests can arrive (per phone/email per day, and overall per hour). Only admins can read them.
-- Until this has been run, the form falls back to opening an email to contact@heynomnom.in, so nothing is lost.

create table if not exists public.demo_requests (
  id          uuid primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  name        text not null,
  venue       text not null,
  city        text,
  phone       text,
  email       text,
  interest    text not null default 'demo' check (interest in ('demo', 'pilot', 'question')),
  message     text,
  page        text,
  status      text not null default 'new' check (status in ('new', 'contacted', 'closed'))
);
create index if not exists demo_requests_created on public.demo_requests (created_at desc);

alter table public.demo_requests enable row level security;

drop policy if exists "admins read demo requests" on public.demo_requests;
create policy "admins read demo requests" on public.demo_requests
  for select to authenticated using (public.is_admin());

drop policy if exists "admins update demo requests" on public.demo_requests;
create policy "admins update demo requests" on public.demo_requests
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

create or replace function public.request_demo(
  p_name text, p_venue text, p_city text default '', p_phone text default '', p_email text default '',
  p_interest text default 'demo', p_message text default '', p_page text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  n   text := left(nullif(trim(p_name), ''), 120);
  v   text := left(nullif(trim(p_venue), ''), 160);
  ph  text := left(nullif(regexp_replace(coalesce(p_phone, ''), '[^0-9+]', '', 'g'), ''), 20);
  em  text := left(nullif(lower(trim(p_email)), ''), 200);
  r   public.demo_requests;
begin
  if n is null or v is null then raise exception 'Please add your name and your restaurant or café.'; end if;
  if ph is null and em is null then raise exception 'Please add a phone number or an email.'; end if;
  if em is not null and em !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Please check the email address.'; end if;
  if p_interest not in ('demo', 'pilot', 'question') then p_interest := 'demo'; end if;

  -- Limits: 3 requests a day from the same phone or email, 60 an hour in total.
  if (select count(*) from public.demo_requests
       where created_at > now() - interval '1 day' and ((ph is not null and phone = ph) or (em is not null and email = em))) >= 3 then
    raise exception 'Thanks, we already have your request and will be in touch.';
  end if;
  if (select count(*) from public.demo_requests where created_at > now() - interval '1 hour') >= 60 then
    raise exception 'Please try again in a little while, or email contact@heynomnom.in.';
  end if;

  insert into public.demo_requests (name, venue, city, phone, email, interest, message, page)
  values (n, v, left(nullif(trim(p_city), ''), 80), ph, em, p_interest, left(nullif(trim(p_message), ''), 2000), left(nullif(trim(p_page), ''), 200))
  returning * into r;
  return jsonb_build_object('id', r.id);
end;
$$;

revoke all on function public.request_demo(text, text, text, text, text, text, text, text) from public;
grant execute on function public.request_demo(text, text, text, text, text, text, text, text) to anon, authenticated;
