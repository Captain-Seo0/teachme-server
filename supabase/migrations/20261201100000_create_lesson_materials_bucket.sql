-- lesson-materials: private bucket for lesson material files.
-- Path rule: {user_id}/{lesson_id}/{file name}
--
-- ROLLBACK (run manually, in this order):
--   drop policy if exists lesson_materials_storage_select_own on storage.objects;
--   drop policy if exists lesson_materials_storage_insert_own on storage.objects;
--   drop policy if exists lesson_materials_storage_update_own on storage.objects;
--   drop policy if exists lesson_materials_storage_delete_own on storage.objects;
--   -- Empty the bucket first via the Storage API or Dashboard
--   -- (Storage > lesson-materials). Do not delete rows from storage.objects
--   -- with SQL: the files would stay in the underlying object store.
--   delete from storage.buckets where id = 'lesson-materials';

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'lesson-materials',
  'lesson-materials',
  false, -- private: access only through the policies below / signed URLs
  20971520, -- 20 MB
  array['application/pdf', 'image/png', 'image/jpeg']
);

-- Only the caller's own folder ({auth.uid()}/...).

create policy lesson_materials_storage_select_own
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'lesson-materials'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

create policy lesson_materials_storage_insert_own
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'lesson-materials'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

create policy lesson_materials_storage_update_own
  on storage.objects for update
  to authenticated
  using (
    bucket_id = 'lesson-materials'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  )
  with check (
    bucket_id = 'lesson-materials'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

create policy lesson_materials_storage_delete_own
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'lesson-materials'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );
