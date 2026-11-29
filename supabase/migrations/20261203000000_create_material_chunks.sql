-- Material processing output: text chunks with embeddings (RAG) and key concepts.
-- Written by the `materials` Edge Function; read by `sessions` (questions, hints, report).
--
-- ROLLBACK (run manually, in this order):
--   drop function if exists public.match_material_chunks(uuid, extensions.vector, integer);
--   drop table if exists public.material_concepts;
--   drop table if exists public.material_chunks;
--   alter table public.lesson_materials drop column if exists processing_error;

-- ---------------------------------------------------------------------------
-- lesson_materials: keep the failure reason for the failed state
-- ---------------------------------------------------------------------------

alter table public.lesson_materials
  add column processing_error text;

-- ---------------------------------------------------------------------------
-- material_chunks
-- One row = one piece of extracted text (about 800 chars) and its embedding.
-- lesson_id is copied from the material so a lesson's chunks can be searched at once.
-- embedding: OpenAI text-embedding-3-small (1536 dims).
-- ---------------------------------------------------------------------------

create table public.material_chunks (
  id          bigint generated always as identity primary key,
  material_id uuid not null references public.lesson_materials (id) on delete cascade,
  lesson_id   uuid not null references public.lessons (id) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  page        integer not null,
  chunk_index integer not null,
  content     text not null,
  embedding   extensions.vector(1536),
  created_at  timestamptz not null default now(),

  constraint material_chunks_page_check check (page >= 1),
  constraint material_chunks_content_check check (char_length(content) between 1 and 4000),
  constraint material_chunks_unique unique (material_id, chunk_index)
);

create index material_chunks_lesson_id_idx on public.material_chunks (lesson_id, page, chunk_index);
create index material_chunks_embedding_idx
  on public.material_chunks using hnsw (embedding extensions.vector_cosine_ops);

alter table public.material_chunks enable row level security;

-- Clients only read (the material viewer during a lesson). Writes come from the
-- Edge Function with the service role.
create policy material_chunks_select_own
  on public.material_chunks for select
  to authenticated
  using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- material_concepts
-- Key concepts extracted from a lesson's materials (name, definition, evidence).
-- The report judges each of these as correct / vague / missing / misconception.
-- ---------------------------------------------------------------------------

create table public.material_concepts (
  id          uuid primary key default gen_random_uuid(),
  lesson_id   uuid not null references public.lessons (id) on delete cascade,
  material_id uuid references public.lesson_materials (id) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  name        text not null,
  definition  text not null,
  source_text text,
  page        integer,
  sort_order  integer not null default 0,
  created_at  timestamptz not null default now(),

  constraint material_concepts_name_check check (char_length(name) between 1 and 100)
);

create index material_concepts_lesson_id_idx on public.material_concepts (lesson_id, sort_order);

alter table public.material_concepts enable row level security;

create policy material_concepts_select_own
  on public.material_concepts for select
  to authenticated
  using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- match_material_chunks: cosine search within one lesson.
-- security invoker: RLS still applies (callers only see their own chunks).
-- ---------------------------------------------------------------------------

create function public.match_material_chunks(
  p_lesson_id uuid,
  p_query_embedding extensions.vector(1536),
  p_match_count integer default 4
)
returns table (
  id          bigint,
  material_id uuid,
  page        integer,
  content     text,
  similarity  double precision
)
language sql
stable
security invoker
set search_path = ''
as $$
  select
    c.id,
    c.material_id,
    c.page,
    c.content,
    1 - (c.embedding operator(extensions.<=>) p_query_embedding) as similarity
  from public.material_chunks c
  where c.lesson_id = p_lesson_id
    and c.embedding is not null
  order by c.embedding operator(extensions.<=>) p_query_embedding
  limit least(greatest(p_match_count, 1), 20);
$$;

revoke execute on function public.match_material_chunks(uuid, extensions.vector, integer) from public, anon;
grant execute on function public.match_material_chunks(uuid, extensions.vector, integer) to authenticated, service_role;
