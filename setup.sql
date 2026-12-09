-- =============================================================
-- Tracker: database setup
-- Paste this whole file into Supabase > SQL Editor > New query,
-- then click "Run". It is safe to run more than once.
-- =============================================================

-- ---------- Tasks ----------
create table if not exists public.tasks (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title            text not null,
  description      text not null default '',
  status           text not null default 'todo',
  priority         text not null default 'normal',
  tag              text,
  due_date         date,
  subtasks         jsonb not null default '[]'::jsonb,
  time_spent       integer not null default 0,          -- seconds logged
  timer_started_at timestamptz,                         -- set while the timer is running
  time_log         jsonb not null default '{}'::jsonb,  -- seconds per day, e.g. {"2026-12-09": 1500}
  completed_at     timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

-- ---------- Notes ----------
create table if not exists public.notes (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title        text not null default '',
  body         text not null default '',
  tags         text[] not null default '{}',
  task_id      uuid references public.tasks(id) on delete set null,
  attachments  jsonb not null default '[]'::jsonb,      -- images and voice clips
  recall_level integer not null default 0,
  recall_due   date,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

-- ---------- Settings (tags, preferences) ----------
create table if not exists public.settings (
  user_id    uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  data       jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- (for databases created with an earlier version of this script)
alter table public.tasks add column if not exists time_log jsonb not null default '{}'::jsonb;

create index if not exists tasks_user_idx on public.tasks(user_id);
create index if not exists notes_user_idx on public.notes(user_id);

-- ---------- Privacy: every row belongs to its owner only ----------
alter table public.tasks    enable row level security;
alter table public.notes    enable row level security;
alter table public.settings enable row level security;

drop policy if exists "own tasks" on public.tasks;
create policy "own tasks" on public.tasks for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

drop policy if exists "own notes" on public.notes;
create policy "own notes" on public.notes for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

drop policy if exists "own settings" on public.settings;
create policy "own settings" on public.settings for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- ---------- Private file storage for images and voice notes ----------
insert into storage.buckets (id, name, public, file_size_limit)
values ('media', 'media', false, 26214400)   -- 25 MB per file
on conflict (id) do nothing;

drop policy if exists "media read own"   on storage.objects;
drop policy if exists "media add own"    on storage.objects;
drop policy if exists "media change own" on storage.objects;
drop policy if exists "media delete own" on storage.objects;

create policy "media read own" on storage.objects for select to authenticated
  using (bucket_id = 'media' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "media add own" on storage.objects for insert to authenticated
  with check (bucket_id = 'media' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "media change own" on storage.objects for update to authenticated
  using (bucket_id = 'media' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "media delete own" on storage.objects for delete to authenticated
  using (bucket_id = 'media' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- Done. You should see "Success. No rows returned".
