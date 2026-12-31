-- 005_nia_intake.sql
-- Zip intake for Nia: a private bucket for uploaded zips and their unpacked
-- files, plus one row per batch so you can see what Nia received and where
-- she routed it. Run once in the Supabase SQL editor for the CrewwOS project.

insert into storage.buckets (id, name, public, file_size_limit)
values ('crewos-intake', 'crewos-intake', false, 104857600) -- private, 100 MB per object
on conflict (id) do nothing;

create table if not exists public.nia_intake_batches (
  id           uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id      text not null,
  zip_path     text not null,
  note         text,
  status       text not null default 'processing', -- processing | routed | failed
  file_count   int  not null default 0,
  manifest     jsonb not null default '[]'::jsonb,
  nia_reply    text,
  error        text,
  created_at   timestamptz not null default now(),
  completed_at timestamptz
);

create index if not exists nia_intake_batches_workspace_idx
  on public.nia_intake_batches (workspace_id, created_at desc);

-- Server routes use the service role; nobody reads this table from the browser.
alter table public.nia_intake_batches enable row level security;
