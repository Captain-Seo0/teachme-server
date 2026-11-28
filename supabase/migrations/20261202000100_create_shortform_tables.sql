-- TeachTok (shortform) tables: shortforms, likes, saves, comments, follows, blocks, reports,
-- plus counters, the public_profiles view and the private `shortforms` Storage bucket.
--
-- Clients may read published shortforms and manage their own likes / saves / comments / follows /
-- blocks / reports directly (RLS). Creating or changing a shortform row, and signing video URLs,
-- is done by Edge Functions with the service role (no client insert/update/delete policy).
--
-- ROLLBACK (run manually, in this order; drops all TeachTok data):
--   drop policy if exists shortforms_storage_select_own on storage.objects;
--   -- Empty the bucket first via the Storage API or Dashboard (Storage > shortforms);
--   -- do not delete rows from storage.objects with SQL.
--   delete from storage.buckets where id = 'shortforms';
--   drop view if exists public.public_profiles;
--   drop table if exists public.content_reports;
--   drop table if exists public.user_blocks;
--   drop table if exists public.follows;
--   drop table if exists public.shortform_comments;
--   drop table if exists public.shortform_saves;
--   drop table if exists public.shortform_likes;
--   drop table if exists public.shortforms;
--   drop function if exists public.bump_shortform_like_count();
--   drop function if exists public.bump_shortform_comment_count();
--   drop type if exists public.report_status;
--   drop type if exists public.report_target;
--   drop type if exists public.shortform_status;

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------

create type public.shortform_status as enum (
  'selecting', -- picking highlights / writing the script
  'rendering', -- Creatomate render in progress
  'ready',     -- video stored, visible in the feed
  'failed'
);

create type public.report_target as enum ('shortform', 'comment', 'user');
create type public.report_status as enum ('open', 'reviewed', 'dismissed');

-- ---------------------------------------------------------------------------
-- shortforms: one per lesson. Written by Edge Functions only.
-- video_path / thumbnail_path = object paths in the private `shortforms` bucket:
--   {user_id}/{shortform_id}/video.mp4, {user_id}/{shortform_id}/thumbnail.jpg
-- ---------------------------------------------------------------------------

create table public.shortforms (
  id                  uuid primary key default gen_random_uuid(),
  lesson_id           uuid not null unique references public.lessons (id) on delete cascade,
  user_id             uuid not null references auth.users (id) on delete cascade,
  title               text not null default '',
  subject_name        text not null,
  unit_name           text,
  ai_student          public.ai_student,
  ai_generated        boolean not null default true,
  status              public.shortform_status not null default 'selecting',
  target_duration_sec int not null default 45,
  duration_sec        int,
  script              text,
  creatomate_render_id text,
  video_path          text,
  thumbnail_path      text,
  error_code          text,
  like_count          int not null default 0,
  comment_count       int not null default 0,
  published_at        timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),

  constraint shortforms_title_check check (char_length(title) <= 100),
  constraint shortforms_target_duration_check check (target_duration_sec between 30 and 60),
  constraint shortforms_counts_check check (like_count >= 0 and comment_count >= 0),
  constraint shortforms_ready_check
    check (status <> 'ready' or (video_path is not null and published_at is not null))
);

create index shortforms_feed_idx
  on public.shortforms (published_at desc, id desc) where status = 'ready';
create index shortforms_user_id_idx on public.shortforms (user_id, created_at desc);
create index shortforms_creatomate_render_id_idx
  on public.shortforms (creatomate_render_id) where creatomate_render_id is not null;

create trigger shortforms_set_updated_at
  before update on public.shortforms
  for each row execute function public.set_updated_at();

alter table public.shortforms enable row level security;

-- Published videos are visible to every signed-in user; owners also see their own in-progress rows.
create policy shortforms_select_published_or_own
  on public.shortforms for select
  to authenticated
  using (status = 'ready' or user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- shortform_likes / shortform_saves
-- ---------------------------------------------------------------------------

create table public.shortform_likes (
  shortform_id uuid not null references public.shortforms (id) on delete cascade,
  user_id      uuid not null references auth.users (id) on delete cascade,
  created_at   timestamptz not null default now(),
  primary key (shortform_id, user_id)
);

create index shortform_likes_user_id_idx on public.shortform_likes (user_id, created_at desc);

create table public.shortform_saves (
  shortform_id uuid not null references public.shortforms (id) on delete cascade,
  user_id      uuid not null references auth.users (id) on delete cascade,
  created_at   timestamptz not null default now(),
  primary key (shortform_id, user_id)
);

create index shortform_saves_user_id_idx on public.shortform_saves (user_id, created_at desc);

alter table public.shortform_likes enable row level security;
alter table public.shortform_saves enable row level security;

-- Likes are countable by everyone (the counter is on shortforms) but rows are only read by their owner.
create policy shortform_likes_select_own
  on public.shortform_likes for select to authenticated
  using (user_id = (select auth.uid()));

create policy shortform_likes_insert_own
  on public.shortform_likes for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (select 1 from public.shortforms s where s.id = shortform_id and s.status = 'ready')
  );

create policy shortform_likes_delete_own
  on public.shortform_likes for delete to authenticated
  using (user_id = (select auth.uid()));

create policy shortform_saves_select_own
  on public.shortform_saves for select to authenticated
  using (user_id = (select auth.uid()));

create policy shortform_saves_insert_own
  on public.shortform_saves for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (select 1 from public.shortforms s where s.id = shortform_id and s.status = 'ready')
  );

create policy shortform_saves_delete_own
  on public.shortform_saves for delete to authenticated
  using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- shortform_comments
-- ---------------------------------------------------------------------------

create table public.shortform_comments (
  id           uuid primary key default gen_random_uuid(),
  shortform_id uuid not null references public.shortforms (id) on delete cascade,
  user_id      uuid not null references auth.users (id) on delete cascade,
  body         text not null,
  created_at   timestamptz not null default now(),

  constraint shortform_comments_body_check
    check (body = btrim(body) and char_length(body) between 1 and 500)
);

create index shortform_comments_shortform_id_idx
  on public.shortform_comments (shortform_id, created_at, id);
create index shortform_comments_user_id_idx on public.shortform_comments (user_id);

alter table public.shortform_comments enable row level security;

create policy shortform_comments_select_visible
  on public.shortform_comments for select to authenticated
  using (
    exists (
      select 1 from public.shortforms s
      where s.id = shortform_id and (s.status = 'ready' or s.user_id = (select auth.uid()))
    )
  );

create policy shortform_comments_insert_own
  on public.shortform_comments for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (select 1 from public.shortforms s where s.id = shortform_id and s.status = 'ready')
  );

create policy shortform_comments_delete_own
  on public.shortform_comments for delete to authenticated
  using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- Counters. security definer so clients never need update rights on shortforms.
-- ---------------------------------------------------------------------------

create function public.bump_shortform_like_count()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    update public.shortforms set like_count = like_count + 1 where id = new.shortform_id;
  else
    update public.shortforms set like_count = greatest(like_count - 1, 0) where id = old.shortform_id;
  end if;
  return null;
end;
$$;

create function public.bump_shortform_comment_count()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    update public.shortforms set comment_count = comment_count + 1 where id = new.shortform_id;
  else
    update public.shortforms set comment_count = greatest(comment_count - 1, 0) where id = old.shortform_id;
  end if;
  return null;
end;
$$;

revoke all on function public.bump_shortform_like_count() from public, anon, authenticated;
revoke all on function public.bump_shortform_comment_count() from public, anon, authenticated;

create trigger shortform_likes_count
  after insert or delete on public.shortform_likes
  for each row execute function public.bump_shortform_like_count();

create trigger shortform_comments_count
  after insert or delete on public.shortform_comments
  for each row execute function public.bump_shortform_comment_count();

-- ---------------------------------------------------------------------------
-- follows / user_blocks
-- ---------------------------------------------------------------------------

create table public.follows (
  follower_id uuid not null references auth.users (id) on delete cascade,
  followee_id uuid not null references auth.users (id) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (follower_id, followee_id),
  constraint follows_not_self_check check (follower_id <> followee_id)
);

create index follows_followee_id_idx on public.follows (followee_id);

alter table public.follows enable row level security;

-- Both sides may see the relation (follower / following lists, counts).
create policy follows_select_involved
  on public.follows for select to authenticated
  using (follower_id = (select auth.uid()) or followee_id = (select auth.uid()));

create policy follows_insert_own
  on public.follows for insert to authenticated
  with check (follower_id = (select auth.uid()));

create policy follows_delete_own
  on public.follows for delete to authenticated
  using (follower_id = (select auth.uid()));

create table public.user_blocks (
  blocker_id uuid not null references auth.users (id) on delete cascade,
  blocked_id uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id),
  constraint user_blocks_not_self_check check (blocker_id <> blocked_id)
);

create index user_blocks_blocked_id_idx on public.user_blocks (blocked_id);

alter table public.user_blocks enable row level security;

-- Only the blocker can see or change a block (the blocked user must not learn about it).
create policy user_blocks_select_own
  on public.user_blocks for select to authenticated
  using (blocker_id = (select auth.uid()));

create policy user_blocks_insert_own
  on public.user_blocks for insert to authenticated
  with check (blocker_id = (select auth.uid()));

create policy user_blocks_delete_own
  on public.user_blocks for delete to authenticated
  using (blocker_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- content_reports: write-only for clients (reviewed with the service role).
-- ---------------------------------------------------------------------------

create table public.content_reports (
  id          uuid primary key default gen_random_uuid(),
  reporter_id uuid not null references auth.users (id) on delete cascade,
  target_type public.report_target not null,
  target_id   uuid not null,
  reason      text not null,
  status      public.report_status not null default 'open',
  created_at  timestamptz not null default now(),

  constraint content_reports_reason_check
    check (char_length(reason) between 1 and 500),
  constraint content_reports_unique_per_reporter unique (reporter_id, target_type, target_id)
);

alter table public.content_reports enable row level security;

create policy content_reports_insert_own
  on public.content_reports for insert to authenticated
  with check (reporter_id = (select auth.uid()) and status = 'open');

-- ---------------------------------------------------------------------------
-- public_profiles: the only columns of other users that clients may read.
-- Runs with the view owner's rights on purpose (profiles RLS is own-row only).
-- ---------------------------------------------------------------------------

create view public.public_profiles as
  select id, nickname, avatar, avatar_url, school_name
  from public.profiles;

revoke all on public.public_profiles from public, anon;
grant select on public.public_profiles to authenticated;

-- ---------------------------------------------------------------------------
-- Storage: private `shortforms` bucket. Videos are served through signed URLs created by
-- Edge Functions; clients only get a direct read policy for their own folder.
-- ---------------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('shortforms', 'shortforms', false, 104857600, array['video/mp4', 'image/jpeg'])
on conflict (id) do nothing;

create policy shortforms_storage_select_own
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'shortforms'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );
