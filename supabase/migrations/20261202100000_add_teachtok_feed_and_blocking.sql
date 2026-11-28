-- TeachTok: block-aware visibility, feed function, and follow cleanup on block.
--
-- Rollback (manual):
--   drop trigger user_blocks_remove_follows on public.user_blocks;
--   drop function public.remove_follows_on_block();
--   drop function public.get_teachtok_feed(text, int, int);
--   restore the two policies below to their definitions in 20261202000000_create_shortform_tables.sql;
--   drop function public.has_block_with(uuid);

-- ---------------------------------------------------------------------------
-- has_block_with: true if the signed-in user blocked `other`, or `other` blocked them.
-- security definer because user_blocks rows are only readable by the blocker.
-- Returns only a boolean about the caller's own relationships.
-- ---------------------------------------------------------------------------

create function public.has_block_with(other uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.user_blocks b
    where (b.blocker_id = (select auth.uid()) and b.blocked_id = other)
       or (b.blocker_id = other and b.blocked_id = (select auth.uid()))
  );
$$;

revoke all on function public.has_block_with(uuid) from public, anon;
grant execute on function public.has_block_with(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Policies: hide blocked users' videos and comments; no new comments on their videos.
-- Own rows stay visible.
-- ---------------------------------------------------------------------------

drop policy shortforms_select_published_or_own on public.shortforms;
create policy shortforms_select_published_or_own
  on public.shortforms for select
  to authenticated
  using (
    user_id = (select auth.uid())
    or (status = 'ready' and not public.has_block_with(user_id))
  );

drop policy shortform_comments_select_visible on public.shortform_comments;
create policy shortform_comments_select_visible
  on public.shortform_comments for select to authenticated
  using (
    user_id = (select auth.uid())
    or (
      not public.has_block_with(user_id)
      and exists (
        select 1 from public.shortforms s
        where s.id = shortform_id and (s.status = 'ready' or s.user_id = (select auth.uid()))
      )
    )
  );

drop policy shortform_comments_insert_own on public.shortform_comments;
create policy shortform_comments_insert_own
  on public.shortform_comments for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.shortforms s
      where s.id = shortform_id and s.status = 'ready' and not public.has_block_with(s.user_id)
    )
  );

-- ---------------------------------------------------------------------------
-- Blocking removes follows in both directions.
-- ---------------------------------------------------------------------------

create function public.remove_follows_on_block()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.follows
  where (follower_id = new.blocker_id and followee_id = new.blocked_id)
     or (follower_id = new.blocked_id and followee_id = new.blocker_id);
  return new;
end;
$$;

revoke all on function public.remove_follows_on_block() from public, anon, authenticated;

create trigger user_blocks_remove_follows
  after insert on public.user_blocks
  for each row execute function public.remove_follows_on_block();

-- ---------------------------------------------------------------------------
-- get_teachtok_feed: one page of the feed for the signed-in user.
--   p_tab: 'recommended' (newest) | 'popular' (most liked) | 'school' (same school) | 'following'
-- security invoker: RLS applies, so blocked users' videos are already excluded.
-- Called by the `feed` Edge Function, which turns video_path / thumbnail_path into signed URLs.
-- ---------------------------------------------------------------------------

create function public.get_teachtok_feed(
  p_tab    text default 'recommended',
  p_limit  int  default 10,
  p_offset int  default 0
)
returns table (
  id             uuid,
  title          text,
  video_path     text,
  thumbnail_path text,
  duration_sec   int,
  ai_generated   boolean,
  subject_name   text,
  unit_name      text,
  ai_student     public.ai_student,
  author_id      uuid,
  author_nickname text,
  author_avatar  text,
  like_count     int,
  comment_count  int,
  liked          boolean,
  saved          boolean,
  following      boolean,
  published_at   timestamptz
)
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  me uuid := (select auth.uid());
  my_school text;
begin
  if p_tab not in ('recommended', 'popular', 'school', 'following') then
    raise exception 'invalid tab: %', p_tab using errcode = '22023';
  end if;

  select pr.school_name into my_school from public.profiles pr where pr.id = me;

  return query
  select
    s.id, s.title, s.video_path, s.thumbnail_path, s.duration_sec, s.ai_generated,
    s.subject_name, s.unit_name, s.ai_student,
    s.user_id, pp.nickname, pp.avatar,
    s.like_count, s.comment_count,
    exists (select 1 from public.shortform_likes l where l.shortform_id = s.id and l.user_id = me),
    exists (select 1 from public.shortform_saves v where v.shortform_id = s.id and v.user_id = me),
    exists (select 1 from public.follows f where f.follower_id = me and f.followee_id = s.user_id),
    s.published_at
  from public.shortforms s
  join public.public_profiles pp on pp.id = s.user_id
  where s.status = 'ready'
    and (
      p_tab in ('recommended', 'popular')
      or (p_tab = 'school' and pp.school_name = my_school)
      or (p_tab = 'following'
          and exists (select 1 from public.follows f where f.follower_id = me and f.followee_id = s.user_id))
    )
  order by
    case when p_tab = 'popular' then s.like_count end desc nulls last,
    s.published_at desc,
    s.id desc
  limit least(greatest(p_limit, 1), 30)
  offset greatest(p_offset, 0);
end;
$$;

revoke all on function public.get_teachtok_feed(text, int, int) from public, anon;
grant execute on function public.get_teachtok_feed(text, int, int) to authenticated;
