-- Restrict which columns the app (role `authenticated`) may write on lesson tables.
--
-- Why: the update/insert RLS policies only check ownership, so a user could write
-- server-managed columns directly: lessons.status / duration_sec / used_hint,
-- lesson_materials.processing_status / processing_error (e.g. reset to `pending`
-- and call POST /materials in a loop = unlimited OpenAI cost, or insert `done` to
-- skip processing). Column privileges close that. RLS policies and SELECT
-- privileges are NOT changed; service_role (Edge Functions) is not affected.
--
-- Columns the app really writes (teachme-client lessonService.ts / sessionService.ts):
--   lessons           insert: user_id, subject_name, ai_student     update: none
--   lesson_materials  insert: lesson_id, user_id, file_path, file_name, mime_type,
--                             size_bytes, note                      update: note (by design)
--   lesson_memos      upsert: lesson_id, user_id, mode, strokes, text
--
-- `anon` also holds INSERT/UPDATE on these tables (Supabase default privileges).
-- RLS already denies it, but it never writes here, so the privileges are revoked.
--
-- Also: file_path must not contain '..' segments (or encoded dots), and the memo
-- update policy now re-checks that the lesson belongs to the caller.
--
-- ROLLBACK (run manually, in this order):
--   -- 1. memo policy back to the original (no lesson ownership check)
--   drop policy if exists lesson_memos_update_own on public.lesson_memos;
--   create policy lesson_memos_update_own
--     on public.lesson_memos for update
--     to authenticated
--     using (user_id = (select auth.uid()))
--     with check (user_id = (select auth.uid()));
--   -- 2. original file_path constraint
--   alter table public.lesson_materials drop constraint lesson_materials_file_path_check;
--   alter table public.lesson_materials
--     add constraint lesson_materials_file_path_check
--     check (file_path like user_id::text || '/' || lesson_id::text || '/%');
--   -- 3. table-level privileges back (this reopens the hole described above)
--   grant insert, update on public.lessons to authenticated;
--   grant insert, update on public.lesson_materials to authenticated;
--   grant insert, update on public.lesson_memos to authenticated;
--   -- 4. anon privileges back (Supabase default)
--   grant insert, update on public.lessons to anon;
--   grant insert, update on public.lesson_materials to anon;
--   grant insert, update on public.lesson_memos to anon;

-- ---------------------------------------------------------------------------
-- anon: no writes on lesson tables (SELECT and RLS are not touched).
-- ---------------------------------------------------------------------------

revoke insert, update on public.lessons from anon;
revoke insert, update on public.lesson_materials from anon;
revoke insert, update on public.lesson_memos from anon;

-- ---------------------------------------------------------------------------
-- lessons: insert only the three columns the app sends; no client updates.
-- Revoking the table-level privilege also drops any column-level grants.
-- ---------------------------------------------------------------------------

revoke insert, update on public.lessons from authenticated;

grant insert (user_id, subject_name, ai_student) on public.lessons to authenticated;

-- ---------------------------------------------------------------------------
-- lesson_materials: processing_status / processing_error are server-managed.
-- ---------------------------------------------------------------------------

revoke insert, update on public.lesson_materials from authenticated;

grant insert (lesson_id, user_id, file_path, file_name, mime_type, size_bytes, note)
  on public.lesson_materials to authenticated;
grant update (note) on public.lesson_materials to authenticated;

-- ---------------------------------------------------------------------------
-- lesson_memos: the app upserts these five columns (updated_at is set by trigger).
-- An upsert's UPDATE branch sets every column in the payload, so lesson_id and
-- user_id must stay updatable here; the policy below keeps them pointing at the
-- caller's own lesson.
-- ---------------------------------------------------------------------------

revoke insert, update on public.lesson_memos from authenticated;

grant insert (lesson_id, user_id, mode, strokes, text) on public.lesson_memos to authenticated;
grant update (lesson_id, user_id, mode, strokes, text) on public.lesson_memos to authenticated;

drop policy if exists lesson_memos_update_own on public.lesson_memos;

create policy lesson_memos_update_own
  on public.lesson_memos for update
  to authenticated
  using (user_id = (select auth.uid()))
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.lessons l
      where l.id = lesson_id and l.user_id = (select auth.uid())
    )
  );

-- ---------------------------------------------------------------------------
-- lesson_materials.file_path: same prefix rule as before, plus no '..' path
-- segment and no percent-encoded dot (%2e), which URL parsers also treat as a dot.
-- Existing rows follow {uid}/{lesson_id}/{random}.{ext}, so they still pass.
-- ---------------------------------------------------------------------------

alter table public.lesson_materials
  drop constraint lesson_materials_file_path_check;

alter table public.lesson_materials
  add constraint lesson_materials_file_path_check
  check (
    file_path like user_id::text || '/' || lesson_id::text || '/%'
    and file_path !~ '(^|/)\.\.(/|$)'
    and file_path !~* '%2e'
  );
