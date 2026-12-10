-- Concept cards: each concept carries 2~4 required elements (each with its textbook sentence)
-- and 1~2 common misconceptions. The report judges every element (correct / wrong / absent)
-- and the understanding score is the share of correct elements.
--   elements:       [{ "id": "A", "text": "...", "source_text": "...", "page": 3 }]
--   misconceptions: [{ "text": "..." }]
-- Rows made before this migration keep '[]'; the report treats their definition as one element.
--
-- Check BEFORE applying (column list must not contain elements / misconceptions):
--   select column_name from information_schema.columns
--   where table_schema = 'public' and table_name = 'material_concepts' order by ordinal_position;
--
-- Check AFTER applying (both columns jsonb, not null, default '[]'::jsonb; existing rows = '[]'):
--   select column_name, data_type, is_nullable, column_default from information_schema.columns
--   where table_schema = 'public' and table_name = 'material_concepts'
--     and column_name in ('elements', 'misconceptions');
--   select count(*) filter (where elements <> '[]'::jsonb) as with_cards, count(*) as total
--   from public.material_concepts;
--
-- ROLLBACK (run manually):
--   alter table public.material_concepts drop column if exists misconceptions;
--   alter table public.material_concepts drop column if exists elements;

alter table public.material_concepts
  add column elements       jsonb not null default '[]'::jsonb,
  add column misconceptions jsonb not null default '[]'::jsonb,
  add constraint material_concepts_elements_array_check check (jsonb_typeof(elements) = 'array'),
  add constraint material_concepts_misconceptions_array_check check (jsonb_typeof(misconceptions) = 'array');
