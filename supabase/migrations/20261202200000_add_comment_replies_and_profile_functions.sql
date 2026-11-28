-- TeachTok: one-level comment replies, comment listing, and profile stats.
--
-- Rollback (manual):
--   drop function public.get_teachtok_profile(uuid);
--   drop function public.get_shortform_comments(uuid);
--   drop trigger shortform_comments_check_parent on public.shortform_comments;
--   drop function public.check_comment_parent();
--   alter table public.shortform_comments drop column parent_id;

-- ---------------------------------------------------------------------------
-- Replies: parent_id points at a top-level comment of the same shortform (one level only).
-- ---------------------------------------------------------------------------

alter table public.shortform_comments
  add column parent_id uuid references public.shortform_comments (id) on delete cascade;

create index shortform_comments_parent_id_idx
  on public.shortform_comments (parent_id) where parent_id is not null;

create function public.check_comment_parent()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  parent record;
begin
  if new.parent_id is null then
    return new;
  end if;
  select c.shortform_id, c.parent_id into parent
  from public.shortform_comments c where c.id = new.parent_id;
  if not found or parent.shortform_id <> new.shortform_id or parent.parent_id is not null then
    raise exception 'invalid reply target' using errcode = '23514';
  end if;
  return new;
end;
$$;

revoke all on function public.check_comment_parent() from public, anon, authenticated;

create trigger shortform_comments_check_parent
  before insert on public.shortform_comments
  for each row execute function public.check_comment_parent();

-- ---------------------------------------------------------------------------
-- get_shortform_comments: all visible comments of a shortform, oldest first.
-- security invoker, so RLS (including block hiding) applies.
-- ---------------------------------------------------------------------------

create function public.get_shortform_comments(p_shortform_id uuid)
returns table (
  id              uuid,
  parent_id       uuid,
  author_id       uuid,
  author_nickname text,
  body            text,
  created_at      timestamptz,
  is_author       boolean
)
language sql
stable
security invoker
set search_path = ''
as $$
  select c.id, c.parent_id, c.user_id, pp.nickname, c.body, c.created_at,
         c.user_id = s.user_id
  from public.shortform_comments c
  join public.shortforms s on s.id = c.shortform_id
  join public.public_profiles pp on pp.id = c.user_id
  where c.shortform_id = p_shortform_id
  order by c.created_at, c.id
  limit 500;
$$;

revoke all on function public.get_shortform_comments(uuid) from public, anon;
grant execute on function public.get_shortform_comments(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- get_teachtok_profile: header data of a profile screen.
-- security definer because follows rows are only visible to the people involved; the function
-- returns aggregates only. Returns no row when the user does not exist or has blocked the caller.
-- ---------------------------------------------------------------------------

create function public.get_teachtok_profile(p_user_id uuid)
returns table (
  id               uuid,
  nickname         text,
  avatar           text,
  school_name      text,
  grade            smallint,
  follower_count   int,
  following_count  int,
  like_count       int,
  viewer_following boolean,
  mutual_names     text[],
  mutual_count     int
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  me uuid := (select auth.uid());
begin
  if me is null then
    return;
  end if;
  if exists (select 1 from public.user_blocks b where b.blocker_id = p_user_id and b.blocked_id = me) then
    return;
  end if;

  return query
  select
    p.id, p.nickname, p.avatar, p.school_name, p.grade,
    (select count(*)::int from public.follows f where f.followee_id = p.id),
    (select count(*)::int from public.follows f where f.follower_id = p.id),
    coalesce((select sum(s.like_count)::int from public.shortforms s
              where s.user_id = p.id and s.status = 'ready'), 0),
    exists (select 1 from public.follows f where f.follower_id = me and f.followee_id = p.id),
    coalesce((
      select array_agg(m.nickname order by m.created_at)
      from (
        select pr.nickname, f1.created_at
        from public.follows f1
        join public.follows f2 on f2.followee_id = f1.follower_id and f2.follower_id = me
        join public.profiles pr on pr.id = f1.follower_id
        where f1.followee_id = p.id and f1.follower_id <> me
        order by f1.created_at limit 2
      ) m
    ), array[]::text[]),
    (select count(*)::int
     from public.follows f1
     join public.follows f2 on f2.followee_id = f1.follower_id and f2.follower_id = me
     where f1.followee_id = p.id and f1.follower_id <> me)
  from public.profiles p
  where p.id = p_user_id;
end;
$$;

revoke all on function public.get_teachtok_profile(uuid) from public, anon;
grant execute on function public.get_teachtok_profile(uuid) to authenticated;
