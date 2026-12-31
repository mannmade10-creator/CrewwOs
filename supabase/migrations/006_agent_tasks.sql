-- 006_agent_tasks.sql
-- Tables for Nia's orchestration engine (lib/orchestrator.ts). They were
-- used by the code but never created, so every orchestrate_task call failed
-- with "Could not find the table 'public.agent_tasks'". Safe to run twice.

create table if not exists public.agent_tasks (
  id               uuid primary key default gen_random_uuid(),
  workspace_id     uuid not null references public.workspaces(id) on delete cascade,
  created_by       text not null,
  original_request text not null,
  status           text not null default 'running', -- running | complete | failed
  created_at       timestamptz not null default now(),
  completed_at     timestamptz
);
create index if not exists agent_tasks_workspace_idx on public.agent_tasks (workspace_id, created_at desc);

create table if not exists public.agent_task_steps (
  id             uuid primary key default gen_random_uuid(),
  task_id        uuid not null references public.agent_tasks(id) on delete cascade,
  step_number    int  not null,
  assigned_agent text not null,
  instruction    text not null,
  depends_on     int[] not null default '{}',
  status         text not null default 'pending', -- pending | running | complete | failed
  output_data    jsonb,
  started_at     timestamptz,
  completed_at   timestamptz,
  created_at     timestamptz not null default now(),
  unique (task_id, step_number)
);

create table if not exists public.agent_handoffs (
  id         uuid primary key default gen_random_uuid(),
  task_id    uuid not null references public.agent_tasks(id) on delete cascade,
  from_agent text not null,
  to_agent   text not null,
  payload    jsonb,
  created_at timestamptz not null default now()
);
create index if not exists agent_handoffs_task_idx on public.agent_handoffs (task_id);

-- Only the server (service role) touches these tables.
alter table public.agent_tasks      enable row level security;
alter table public.agent_task_steps enable row level security;
alter table public.agent_handoffs   enable row level security;

-- Make PostgREST see the new tables right away.
notify pgrst, 'reload schema';
