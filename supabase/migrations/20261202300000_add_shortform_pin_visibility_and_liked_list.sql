-- TeachTok: owners can pin / hide / delete their own shortforms; liked-videos list.
--
-- Rollback (manual):
--   drop function public.get_my_liked_shortforms(int, int);
--   drop policy shortforms_update_own on public.shortforms;
--   drop policy shortforms_delete_own on public.shortforms;
--   revoke update on public.shortforms from authenticated;
--   restore shortforms_select_published_or_own to its definition in 20261202100000_add_teachtok_feed_and_blocking.sql;
--   alter table public.shortforms drop column is_pinned, drop column visibility;

alter table public.shortforms
  add column is_pinned  boolean not null default false,
  add column visibility text    not null default 'public',
  add constraint shortforms_visibility_check check (visibility in ('public', 'private'));

-- Private videos are visible to the owner only (feed, profile lists, comments and likes all go through this policy).
drop policy shortforms_select_published_or_own on public.shortforms;
create policy shortforms_select_published_or_own
  on public.shortforms for select
  to authenticated
  using (
    user_id = (select auth.uid())
    or (status = 'ready' and visibility = 'public' and not public.has_block_with(user_id))
  );

-- Owners may change only these columns; everything else (status, paths, counters) stays server-only.
revoke update on public.shortforms from authenticated;
grant update (title, is_pinned, visibility) on public.shortforms to authenticated;

create policy shortforms_update_own
  on public.shortforms for update
  to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

-- Deleting removes the row (likes, saves, comments cascade). Files in the `shortforms` bucket are not
-- removed by this policy and must be cleaned up by a server job.
create policy shortforms_delete_own
  on public.shortforms for delete
  to authenticated
  using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- get_my_liked_shortforms: videos the signed-in user liked, newest like first.
-- security invoker: videos that became hidden (blocked / private) drop out automatically.
-- ---------------------------------------------------------------------------

create function public.get_my_liked_shortforms(p_limit int default 30, p_offset int default 0)
returns table (
  id              uuid,
  title           text,
  subject_name    text,
  like_count      int,
  author_id       uuid,
  author_nickname text
)
language sql
stable
security invoker
set search_path = ''
as $$
  select s.id, s.title, s.subject_name, s.like_count, s.user_id, pp.nickname
  from public.shortform_likes l
  join public.shortforms s on s.id = l.shortform_id
  join public.public_profiles pp on pp.id = s.user_id
  where l.user_id = (select auth.uid()) and s.status = 'ready'
  order by l.created_at desc, s.id desc
  limit least(greatest(p_limit, 1), 60)
  offset greatest(p_offset, 0);
$$;

revoke all on function public.get_my_liked_shortforms(int, int) from public, anon;
grant execute on function public.get_my_liked_shortforms(int, int) to authenticated;
