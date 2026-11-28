-- Lesson setup tables: subjects (fixed list), lessons, lesson_materials.
--
-- ROLLBACK (run manually, in this order; drops all lesson data):
--   drop table if exists public.lesson_materials;
--   drop table if exists public.lessons;
--   drop table if exists public.subjects;
--   drop function if exists public.enforce_lesson_materials_limit();
--   drop type if exists public.material_status;
--   drop type if exists public.lesson_status;
--   -- If the bucket migration was applied, roll that back first
--   -- (files in lesson-materials would otherwise be orphaned).

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------

create type public.lesson_status as enum (
  'setup', -- preparing (subject / materials / AI student)
  'live',  -- teaching in progress
  'ended'
);

-- Same convention as every async job: pending / processing / done / failed.
create type public.material_status as enum (
  'pending',
  'processing',
  'done',
  'failed'
);

-- ---------------------------------------------------------------------------
-- subjects: fixed list for subject search. Read-only for clients
-- (no insert/update/delete policies = denied).
-- ---------------------------------------------------------------------------

create table public.subjects (
  id         uuid primary key default gen_random_uuid(),
  name       text not null unique,
  created_at timestamptz not null default now(),

  constraint subjects_name_check
    check (name = btrim(name) and char_length(name) between 1 and 50)
);

alter table public.subjects enable row level security;

create policy subjects_select_authenticated
  on public.subjects for select
  to authenticated
  using (true);

-- ---------------------------------------------------------------------------
-- lessons
-- subject_name is free text (custom subjects allowed): no FK to subjects.
-- ai_student is null until the user picks one.
-- ---------------------------------------------------------------------------

create table public.lessons (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users (id) on delete cascade,
  subject_name text not null,
  ai_student   public.ai_student,
  status       public.lesson_status not null default 'setup',
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),

  constraint lessons_subject_name_check
    check (subject_name = btrim(subject_name) and char_length(subject_name) between 1 and 50)
);

create index lessons_user_id_created_at_idx
  on public.lessons (user_id, created_at desc);

create trigger lessons_set_updated_at
  before update on public.lessons
  for each row execute function public.set_updated_at();

alter table public.lessons enable row level security;

create policy lessons_select_own
  on public.lessons for select
  to authenticated
  using (user_id = (select auth.uid()));

create policy lessons_insert_own
  on public.lessons for insert
  to authenticated
  with check (user_id = (select auth.uid()));

create policy lessons_update_own
  on public.lessons for update
  to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

create policy lessons_delete_own
  on public.lessons for delete
  to authenticated
  using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- lesson_materials
-- file_path = storage path in the lesson-materials bucket:
--   {user_id}/{lesson_id}/{file name}
-- ---------------------------------------------------------------------------

create table public.lesson_materials (
  id                uuid primary key default gen_random_uuid(),
  lesson_id         uuid not null references public.lessons (id) on delete cascade,
  user_id           uuid not null references auth.users (id) on delete cascade,
  file_path         text not null,
  file_name         text not null,
  mime_type         text not null,
  size_bytes        bigint not null,
  note              text,
  processing_status public.material_status not null default 'pending',
  created_at        timestamptz not null default now(),

  constraint lesson_materials_file_path_check
    check (file_path like user_id::text || '/' || lesson_id::text || '/%'),
  constraint lesson_materials_file_name_check
    check (char_length(file_name) between 1 and 255),
  constraint lesson_materials_mime_type_check
    check (mime_type in ('application/pdf', 'image/png', 'image/jpeg')),
  constraint lesson_materials_size_bytes_check
    check (size_bytes > 0 and size_bytes <= 20971520), -- 20 MB
  constraint lesson_materials_note_check
    check (note is null or char_length(note) <= 200)
);

create index lesson_materials_lesson_id_idx on public.lesson_materials (lesson_id);
create index lesson_materials_user_id_idx on public.lesson_materials (user_id);

-- At most 5 materials per lesson. The advisory lock serializes concurrent
-- inserts for the same lesson so two requests cannot both pass the count.
create function public.enforce_lesson_materials_limit()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(new.lesson_id::text, 0));

  if (
    select count(*)
    from public.lesson_materials
    where lesson_id = new.lesson_id
      and id is distinct from new.id
  ) >= 5 then
    raise exception 'A lesson can have at most 5 materials (lesson_id: %)', new.lesson_id
      using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

-- Also fires when lesson_id changes, so a row cannot be moved into a full lesson.
create trigger lesson_materials_limit
  before insert or update of lesson_id on public.lesson_materials
  for each row execute function public.enforce_lesson_materials_limit();

alter table public.lesson_materials enable row level security;

create policy lesson_materials_select_own
  on public.lesson_materials for select
  to authenticated
  using (user_id = (select auth.uid()));

-- The lesson must also belong to the caller.
create policy lesson_materials_insert_own
  on public.lesson_materials for insert
  to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.lessons l
      where l.id = lesson_id and l.user_id = (select auth.uid())
    )
  );

create policy lesson_materials_update_own
  on public.lesson_materials for update
  to authenticated
  using (user_id = (select auth.uid()))
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.lessons l
      where l.id = lesson_id and l.user_id = (select auth.uid())
    )
  );

create policy lesson_materials_delete_own
  on public.lesson_materials for delete
  to authenticated
  using (user_id = (select auth.uid()));
