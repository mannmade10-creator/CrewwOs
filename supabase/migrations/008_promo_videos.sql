-- 008_promo_videos.sql
-- Background jobs for finished 15–30 second promo videos (lib/promo-video.ts).
-- Safe to run twice.

create table if not exists public.promo_videos (
  id                uuid primary key default gen_random_uuid(),
  workspace_id      uuid not null references public.workspaces(id) on delete cascade,
  status            text not null default 'generating', -- generating | rendering | completed | failed
  spec              jsonb not null default '{}'::jsonb,  -- brand, accent, CTA, website, disclaimer, aspect
  scenes            jsonb not null default '[]'::jsonb,  -- per scene: prompt, headline, Higgsfield job, clip URL
  scene_seconds     numeric,
  total_seconds     numeric,
  output_url        text,
  error             text,
  render_started_at timestamptz,
  render_attempts   int not null default 0,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index if not exists promo_videos_pending_idx on public.promo_videos (status, created_at);
create index if not exists promo_videos_workspace_idx on public.promo_videos (workspace_id, created_at desc);
alter table public.promo_videos enable row level security; -- server-only (service role)

notify pgrst, 'reload schema';
