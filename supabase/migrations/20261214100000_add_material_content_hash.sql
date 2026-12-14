-- lesson_materials.content_hash: SHA-256 of the file. The materials function reuses the chunks (and concepts)
-- of an earlier material (any account) with the same file and note instead of reading it again (demo / re-upload speed).
--
-- ROLLBACK (run manually):
--   drop index if exists public.lesson_materials_content_hash_idx;
--   alter table public.lesson_materials drop column if exists content_hash;

alter table public.lesson_materials add column if not exists content_hash text;

create index if not exists lesson_materials_content_hash_idx
  on public.lesson_materials (content_hash)
  where content_hash is not null;
