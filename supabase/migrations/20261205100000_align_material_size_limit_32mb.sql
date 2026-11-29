-- Align the lesson material size limit with what the `materials` function can read: 32MB.
--
-- The function rejects files over 32MB (MAX_READ_BYTES = 32 * 1024 * 1024 = 33554432 in
-- supabase/functions/materials/index.ts, "file_too_large"), but the bucket and the
-- size_bytes check allowed 50MB, so 32-50MB files uploaded fine and then failed processing.
--
-- BEFORE APPLYING, run these one at a time. The new check constraint fails if any
-- existing row is larger than 32MB (33554432 bytes):
--   select conname, pg_get_constraintdef(oid) from pg_constraint
--     where conrelid = 'public.lesson_materials'::regclass and conname = 'lesson_materials_size_bytes_check';
--   select file_size_limit from storage.buckets where id = 'lesson-materials';
--   select id, lesson_id, file_name, size_bytes from public.lesson_materials
--     where size_bytes > 33554432;   -- must return 0 rows
--   If it returns rows, delete those materials (and their files via the Storage API or
--   Dashboard, not with SQL on storage.objects) or ask the owners to split the file first.
--
-- ROLLBACK (back to 50MB; run manually, in this order):
--   update storage.buckets
--     set file_size_limit = 52428800
--     where id = 'lesson-materials';
--   alter table public.lesson_materials
--     drop constraint lesson_materials_size_bytes_check;
--   alter table public.lesson_materials
--     add constraint lesson_materials_size_bytes_check
--     check (size_bytes > 0 and size_bytes <= 52428800);

-- 1. Bucket limit: 32 MB per file.
update storage.buckets
set file_size_limit = 33554432
where id = 'lesson-materials';

-- 2. Replace the size_bytes check with the 32 MB upper bound (same name as before).
alter table public.lesson_materials
  drop constraint lesson_materials_size_bytes_check;

alter table public.lesson_materials
  add constraint lesson_materials_size_bytes_check
  check (size_bytes > 0 and size_bytes <= 33554432); -- 32 MB
