-- Public bucket for the images the short-form video is built from (classroom background, AI students).
-- Creatomate downloads them by URL, so the bucket must be public. Nothing private goes in here:
-- recordings stay in `lesson-audio` and finished videos in `shortforms`, both private.
--
-- Upload once from the Dashboard (Storage > shorts-assets), file names exactly as below:
--   classroom-bg.png (one finished classroom background, 9:16, 1080x1920 ideal),
--   dapdapi-full.png, chorongi-full.png, ttokttogi-full.png, kkanjogi-full.png
-- (the students are the same files as teachme-client/assets/images). No upload policy: only the Dashboard / service role writes.
--
-- ROLLBACK (empty the bucket first via the Storage API or Dashboard, then):
--   delete from storage.buckets where id = 'shorts-assets';

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('shorts-assets', 'shorts-assets', true, 5242880, array['image/png', 'image/jpeg'])
on conflict (id) do nothing;
