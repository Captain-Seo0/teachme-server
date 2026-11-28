-- Seed the fixed subject list (curriculum-based). Re-runnable: existing names are skipped.
--
-- ROLLBACK:
--   delete from public.subjects;
--   -- or only the seeded names: delete from public.subjects where name in (...names below...);

insert into public.subjects (name) values
  -- 국어
  ('국어'), ('화법과 언어'), ('독서와 작문'), ('문학'), ('독서'), ('언어와 매체'),
  -- 수학
  ('수학'), ('대수'), ('미적분I'), ('미적분II'), ('확률과 통계'), ('기하'),
  -- 영어
  ('영어'), ('영어I'), ('영어II'), ('영어 독해와 작문'),
  -- 사회
  ('사회'), ('통합사회'), ('한국사'), ('세계사'), ('동아시아사'),
  ('한국지리'), ('세계지리'), ('경제'), ('정치와 법'), ('사회·문화'),
  ('생활과 윤리'), ('윤리와 사상'), ('현대 사회와 윤리'),
  -- 과학
  ('과학'), ('통합과학'), ('물리학I'), ('물리학II'), ('화학I'), ('화학II'),
  ('생명과학I'), ('생명과학II'), ('지구과학I'), ('지구과학II'),
  -- 기술·가정, 정보, 제2외국어, 진로
  ('기술·가정'), ('정보'), ('인공지능 기초'),
  ('진로와 직업'), ('한문'), ('일본어'), ('중국어'),
  -- 대학 전공 기초
  ('자료구조'), ('데이터베이스'), ('운영체제'), ('알고리즘'), ('컴퓨터 네트워크')
on conflict (name) do nothing;
