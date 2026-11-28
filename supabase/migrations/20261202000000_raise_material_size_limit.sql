-- Raise the lesson material size limit from 20MB to 50MB.
-- Textbook PDFs often exceed 20MB.
--
-- The project-wide Storage "Upload file size limit" is already 50MB, so the
-- bucket limit below is the effective cap.
--
-- ROLLBACK (restores the 20MB limit; run manually, in this order):
--   -- NOTE: the add constraint step FAILS if any lesson_materials row is
--   -- already larger than 20MB (20971520 bytes). Check first:
--   --      select id, file_name, size_bytes from public.lesson_materials
--   --      where size_bytes > 20971520;
--   --    Delete those rows (and their files via the Storage API) before continuing.
--   --    Files already in the bucket are not re-checked by the bucket limit.
--   alter table public.lesson_materials
--     drop constraint lesson_materials_size_bytes_check;
--   alter table public.lesson_materials
--     add constraint lesson_materials_size_bytes_check
--     check (size_bytes > 0 and size_bytes <= 20971520);
--   update storage.buckets
--     set file_size_limit = 20971520
--     where id = 'lesson-materials';

-- 1. Bucket limit: 50 MB per file.
update storage.buckets
set file_size_limit = 52428800
where id = 'lesson-materials';

-- 2. Replace the size_bytes check with the new 50 MB upper bound.
alter table public.lesson_materials
  drop constraint lesson_materials_size_bytes_check;

alter table public.lesson_materials
  add constraint lesson_materials_size_bytes_check
  check (size_bytes > 0 and size_bytes <= 52428800); -- 50 MB
