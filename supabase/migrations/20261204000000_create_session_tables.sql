-- Teaching session (가르치기 라이브) and AI report tables.
-- Written by the `sessions` Edge Function (service role); the app reads them with RLS.
-- Memos are the exception: the app writes its own memo directly.
--
-- ROLLBACK (run manually, in this order; drops all session data):
--   drop policy if exists lesson_audio_storage_select_own on storage.objects;
--   -- Empty the lesson-audio bucket first via the Storage API or Dashboard, then:
--   delete from storage.buckets where id = 'lesson-audio';
--   drop table if exists public.lesson_reports;
--   drop table if exists public.lesson_memos;
--   drop table if exists public.lesson_utterances;
--   drop table if exists public.lesson_questions;
--   drop type if exists public.lesson_report_status;
--   drop type if exists public.question_result;
--   drop type if exists public.utterance_speaker;
--   drop type if exists public.memo_mode;
--   alter table public.lessons
--     drop column if exists started_at, drop column if exists ended_at,
--     drop column if exists duration_sec, drop column if exists used_hint;

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------

create type public.utterance_speaker as enum ('teacher', 'student');

create type public.question_result as enum (
  'pending', -- asked, not judged yet
  'solved',
  'blocked'  -- 막힌 질문 (shown red in the report timeline)
);

-- Same convention as every async job.
create type public.lesson_report_status as enum ('pending', 'processing', 'done', 'failed');

create type public.memo_mode as enum ('handwriting', 'keyboard');

-- ---------------------------------------------------------------------------
-- lessons: session timing
-- ---------------------------------------------------------------------------

alter table public.lessons
  add column started_at   timestamptz,
  add column ended_at     timestamptz,
  add column duration_sec integer,
  add column used_hint    boolean not null default false,
  add constraint lessons_duration_sec_check check (duration_sec is null or duration_sec >= 0);

-- ---------------------------------------------------------------------------
-- lesson_questions: one AI student question = one cell of the report timeline
-- ---------------------------------------------------------------------------

create table public.lesson_questions (
  id           uuid primary key default gen_random_uuid(),
  lesson_id    uuid not null references public.lessons (id) on delete cascade,
  user_id      uuid not null references auth.users (id) on delete cascade,
  seq          integer not null,
  text         text not null,
  concept      text,
  asked_at_sec integer not null,
  result       public.question_result not null default 'pending',
  my_answer    text,
  hint_used    boolean not null default false,
  created_at   timestamptz not null default now(),

  constraint lesson_questions_seq_check check (seq >= 1),
  constraint lesson_questions_asked_at_sec_check check (asked_at_sec >= 0),
  constraint lesson_questions_unique unique (lesson_id, seq)
);

alter table public.lesson_questions enable row level security;

create policy lesson_questions_select_own
  on public.lesson_questions for select
  to authenticated
  using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- lesson_utterances: the whole conversation (STT of the user, AI student lines)
-- ---------------------------------------------------------------------------

create table public.lesson_utterances (
  id          bigint generated always as identity primary key,
  lesson_id   uuid not null references public.lessons (id) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  speaker     public.utterance_speaker not null,
  text        text not null,
  start_sec   integer not null default 0,
  end_sec     integer,
  question_id uuid references public.lesson_questions (id) on delete set null,
  audio_path  text, -- lesson-audio bucket: {user_id}/{lesson_id}/{start_sec}.{ext}
  created_at  timestamptz not null default now(),

  constraint lesson_utterances_start_sec_check check (start_sec >= 0)
);

create index lesson_utterances_lesson_id_idx on public.lesson_utterances (lesson_id, id);

alter table public.lesson_utterances enable row level security;

create policy lesson_utterances_select_own
  on public.lesson_utterances for select
  to authenticated
  using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- lesson_memos: one memo per lesson (REQ-30). The app writes it directly.
-- ---------------------------------------------------------------------------

create table public.lesson_memos (
  lesson_id  uuid primary key references public.lessons (id) on delete cascade,
  user_id    uuid not null references auth.users (id) on delete cascade,
  mode       public.memo_mode not null default 'handwriting',
  strokes    jsonb not null default '[]'::jsonb, -- [{id, color, width, points:[{x,y}]}]
  text       text not null default '',
  updated_at timestamptz not null default now(),

  constraint lesson_memos_strokes_check check (jsonb_typeof(strokes) = 'array'),
  constraint lesson_memos_text_check check (char_length(text) <= 5000)
);

create trigger lesson_memos_set_updated_at
  before update on public.lesson_memos
  for each row execute function public.set_updated_at();

alter table public.lesson_memos enable row level security;

create policy lesson_memos_select_own
  on public.lesson_memos for select
  to authenticated
  using (user_id = (select auth.uid()));

create policy lesson_memos_insert_own
  on public.lesson_memos for insert
  to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (select 1 from public.lessons l where l.id = lesson_id and l.user_id = (select auth.uid()))
  );

create policy lesson_memos_update_own
  on public.lesson_memos for update
  to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- lesson_reports: AI analysis report (async job, one per lesson)
-- ---------------------------------------------------------------------------

create table public.lesson_reports (
  lesson_id       uuid primary key references public.lessons (id) on delete cascade,
  user_id         uuid not null references auth.users (id) on delete cascade,
  status          public.lesson_report_status not null default 'pending',
  understanding   integer, -- 0~100, AI 학생 이해도
  unit_title      text,    -- e.g. "III. 항상성과 몸의 조절" (inferred from the materials)
  -- [{concept, status: correct|vague|missing|misconception, reason, evidence:{page, quote}|null}]
  concept_results jsonb not null default '[]'::jsonb,
  -- [{concept, feedback, needs_review, evidence:{page, quote}|null}] (부족한 개념 카드, max 2)
  weak_concepts   jsonb not null default '[]'::jsonb,
  summary         text,
  model           text,
  error           text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),

  constraint lesson_reports_understanding_check
    check (understanding is null or understanding between 0 and 100),
  constraint lesson_reports_done_check
    check (status <> 'done' or understanding is not null)
);

create trigger lesson_reports_set_updated_at
  before update on public.lesson_reports
  for each row execute function public.set_updated_at();

alter table public.lesson_reports enable row level security;

create policy lesson_reports_select_own
  on public.lesson_reports for select
  to authenticated
  using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- lesson-audio bucket: recorded explanation chunks (used later for shorts).
-- Uploaded by the `sessions` function (service role). Users can read their own.
-- ---------------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'lesson-audio',
  'lesson-audio',
  false,
  26214400, -- 25 MB (OpenAI transcription limit)
  array['audio/m4a', 'audio/x-m4a', 'audio/mp4', 'audio/mpeg', 'audio/aac', 'audio/wav', 'audio/webm']
);

create policy lesson_audio_storage_select_own
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'lesson-audio'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );
