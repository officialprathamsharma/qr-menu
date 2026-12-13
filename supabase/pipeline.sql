-- NomNom super admin: Pipeline (leads and onboarding tracker) — run once in Supabase → SQL Editor (after admin.sql).
-- One row per restaurant we are talking to, from the first lead to an owner who uses NomNom every day.
-- Existing partners are added by the dashboard the first time the Pipeline tab opens (linked by menu slug).
-- Only super admins (public.is_admin()) can read or change it.

create table if not exists public.pipeline (
  id            uuid primary key default gen_random_uuid(),
  name          text not null,
  slug          text unique references public.menus (slug) on delete set null, -- the restaurant's menu, once made
  stage         text not null default 'lead'
                check (stage in ('lead', 'talked', 'menu', 'pitched', 'followup', 'demo', 'pilot', 'live', 'using', 'lost')),
  contact_name  text,             -- who we deal with (owner, manager)
  contact_role  text,
  phone         text,
  email         text,
  city          text,
  instagram     text,
  source        text,             -- who gave us the lead (a person, a partner, Instagram, walk-in…)
  assigned_to   text,             -- who on our team owns it
  next_step     text,             -- what has to happen next
  next_date     date,             -- by when (follow-up date)
  monthly_price numeric,          -- agreed or quoted price per month
  priority      text not null default 'normal' check (priority in ('high', 'normal', 'low')),
  lost_reason   text,
  notes         text,
  stage_changed_at timestamptz not null default now(),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists pipeline_stage_idx on public.pipeline (stage);
create index if not exists pipeline_next_date_idx on public.pipeline (next_date);

-- History: every stage change and every note, newest first in the dashboard.
create table if not exists public.pipeline_events (
  id         bigint generated always as identity primary key,
  lead_id    uuid not null references public.pipeline (id) on delete cascade,
  kind       text not null default 'note' check (kind in ('note', 'stage', 'created')),
  body       text not null,
  by_email   text,
  created_at timestamptz not null default now()
);
create index if not exists pipeline_events_lead_idx on public.pipeline_events (lead_id, created_at desc);

alter table public.pipeline enable row level security;
alter table public.pipeline_events enable row level security;
drop policy if exists "admins manage pipeline" on public.pipeline;
create policy "admins manage pipeline" on public.pipeline
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists "admins manage pipeline events" on public.pipeline_events;
create policy "admins manage pipeline events" on public.pipeline_events
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- Keep updated_at / stage_changed_at right, and log stage changes automatically.
create or replace function public.pipeline_touch() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.updated_at := now();
  if tg_op = 'UPDATE' and new.stage is distinct from old.stage then
    new.stage_changed_at := now();
    insert into public.pipeline_events (lead_id, kind, body, by_email)
    values (new.id, 'stage', old.stage || '→' || new.stage, auth.jwt() ->> 'email');
  end if;
  return new;
end $$;
drop trigger if exists pipeline_touch on public.pipeline;
create trigger pipeline_touch before update on public.pipeline
  for each row execute function public.pipeline_touch();
