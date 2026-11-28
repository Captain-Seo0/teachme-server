-- Raise the lesson material size limit from 20MB to 50MB.
-- Textbook PDFs often exceed 20MB.
--
-- ROLLBACK (run manually, in this order):
--   -- 1. Rows larger than 20MB would violate the old constraint. Check first:
--   --      select id, file_name, size_bytes from public.lesson_materials
--   --      where size_bytes > 20971520;
--   --    Delete or fix those rows (and their files via the Storage API) before continuing.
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
