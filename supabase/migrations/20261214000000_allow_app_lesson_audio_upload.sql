-- lesson-audio: the app uploads each recorded chunk itself, then calls sessions/turn with its path.
-- (Large multipart bodies sent to the Edge Function were sometimes blocked by the gateway firewall with 403.)
-- Path rule stays {user_id}/{lesson_id}/{start_sec}.{ext}; the function checks the lesson part.
--
-- ROLLBACK (run manually):
--   drop policy if exists lesson_audio_storage_insert_own on storage.objects;
--   drop policy if exists lesson_audio_storage_update_own on storage.objects;

create policy lesson_audio_storage_insert_own
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'lesson-audio'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

-- upsert: a retried chunk overwrites its own file.
create policy lesson_audio_storage_update_own
  on storage.objects for update
  to authenticated
  using (
    bucket_id = 'lesson-audio'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  )
  with check (
    bucket_id = 'lesson-audio'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );
