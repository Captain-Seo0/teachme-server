# DB 스키마

## 규약

- 모든 테이블은 RLS를 켜고 시작한다.
- 비동기 job 테이블의 `status`: `pending` / `processing` / `done` / `failed`
- 스키마 변경은 `supabase/migrations/`에 새 마이그레이션으로만 추가한다.

## Enum

### `study_concern` (온보딩 공부 고민)

| 값 | 화면 문구 | 매칭되는 `ai_student` |
| --- | --- | --- |
| `just_for_fun` | 다 필요 없고 재미가 최고예요 | `chorongi` (초롱이) |
| `cant_explain_terms` | 용어는 외웠는데 설명이 안 돼요 | `dapdapi` (답답이) |
| `confused_causality` | 개념은 아는데 인과관계가 헷갈려요 | `ttokttogi` (똑똑이) |
| `trips_on_tricky_questions` | 응용·함정 문제만 나오면 틀려요 | `kkanjogi` (깐족이) |

- 이 매핑은 Figma 기준이다. `20261127000000_create_profiles.sql`의 주석에는 정정 전 매핑이 남아 있지만, 기존 마이그레이션은 수정하지 않으므로 이 문서가 기준이다.
- DB에는 `study_concern`과 `matched_student`의 짝을 강제하는 제약이 없다. 매핑은 앱이 적용하며, `matched_student`는 이후 자유롭게 바꿀 수 있다.
- 정정 전 매핑(`just_for_fun`→`dapdapi`, `cant_explain_terms`→`chorongi`)으로 저장된 기존 테스트 행이 있을 수 있다. 필요하면 `matched_student`를 직접 고친다.

### `ai_student` (AI 학생)

`dapdapi` · `chorongi` · `ttokttogi` · `kkanjogi`

### `student_type` (학생 구분)

| 값 | 의미 |
| --- | --- |
| `middle_school` | 중학생 |
| `high_school` | 고등학생 |
| `repeat_exam_taker` | N수생 |
| `general` | 일반인 |

### `lesson_status` (수업 상태)

| 값 | 의미 |
| --- | --- |
| `setup` | 수업 준비 중 (과목·자료·AI 학생 선택). 기본값 |
| `live` | 가르치기 진행 중 |
| `ended` | 종료 |

### `utterance_speaker` · `question_result` · `lesson_report_status` · `memo_mode`

| enum | 값 |
| --- | --- |
| `utterance_speaker` | `teacher`(사용자) · `student`(AI 학생) |
| `question_result` | `pending`(답 대기) · `solved` · `blocked`(막힘) |
| `lesson_report_status` | `pending` · `processing` · `done` · `failed` (비동기 job 규약). 신고용 `report_status`와 다름 |
| `memo_mode` | `handwriting` · `keyboard` |

### `material_status` (수업 자료 처리 상태)

`pending` · `processing` · `done` · `failed` (비동기 job 규약과 동일)

### `shortform_status` (숏폼 상태)

`selecting`(하이라이트 선정·대본 작성) → `rendering`(Creatomate 렌더링) → `ready`(피드 노출) / `failed`.

### `report_target` / `report_status` (신고)

대상: `shortform` / `comment` / `user`. 처리 상태: `open` / `reviewed` / `dismissed`.

## 테이블

### `profiles`

사용자당 1행. **row가 있으면 온보딩 완료**로 본다(별도 완료 플래그 없음).

| 컬럼 | 타입 | 제약 | 설명 |
| --- | --- | --- | --- |
| `id` | uuid | PK, `auth.users(id)` 참조, on delete cascade | 사용자 ID |
| `nickname` | text | not null, 2~20자, 앞뒤 공백 불가, `lower(nickname)` 유니크 | 활동명 (대소문자 구분 없이 중복 불가) |
| `avatar` | text | not null, 1~50자 | 기본 아바타 색 식별자. 허용값 `mint` / `peach` / `sky` / `lemon` (앱 규약, DB는 길이만 검사). 프로필 사진이 없을 때 대체로 사용 |
| `avatar_url` | text | null 허용 | 프로필 사진 URL (`avatars` 버킷). null이면 `avatar` 색을 표시 |
| `student_type` | `student_type` | null 허용 | 학생 구분. 기존 row 때문에 nullable이며 신규 가입은 클라이언트에서 필수로 받는다 |
| `school_name` | text | null 허용, 값이 있으면 1~50자·앞뒤 공백 불가 (`profiles_school_name_check`) | 학교 이름. `student_type`에 따라 필수 여부가 달라진다(아래 참고) |
| `school_code` | text | null 허용, `school_name`이 null이면 null | NEIS 표준 학교 코드. 목록에서 못 찾아 직접 입력하면 null |
| `school_kind` | text | null 허용, `school_name`이 null이면 null | `중학교` / `고등학교` (NEIS 값). 직접 입력이면 null |
| `grade` | smallint | null 허용, 값이 있으면 1~3 (`profiles_grade_check`) | 학년. `student_type`에 따라 필수 여부가 달라진다(아래 참고) |
| `study_concern` | `study_concern` | not null | 공부 고민 |
| `matched_student` | `ai_student` | not null | 매칭된 AI 학생 (이후 변경 가능) |
| `created_at` | timestamptz | not null, default `now()` | 생성 시각 |
| `updated_at` | timestamptz | not null, default `now()` | 수정 시각 (update 트리거로 갱신) |

**인덱스**

| 이름 | 대상 | 용도 |
| --- | --- | --- |
| `profiles_nickname_lower_key` | `lower(nickname)` unique | 닉네임 중복 방지 |
| `profiles_school_code_idx` | `school_code` (where `school_code is not null`) | "우리 학교" 피드 조회 |

**`grade`와 `student_type`의 관계** (`profiles_grade_requires_student_type`)

| `student_type` | `grade` |
| --- | --- |
| `middle_school`, `high_school` | 필수 (1~3) |
| `repeat_exam_taker`, `general` | 반드시 null |
| null (기존 row) | 제약 없음 |

**`school_name`과 `student_type`의 관계** (`profiles_school_requires_student_type`)

| `student_type` | `school_name` |
| --- | --- |
| `middle_school`, `high_school` | 필수 |
| `repeat_exam_taker`, `general` | 선택 (null이어도, 값이 있어도 됨) |
| null (기존 row) | 제약 없음 |

**학교 컬럼 간 관계** (`profiles_school_link_requires_name`)

- `school_name`이 null이면 `school_code`, `school_kind`도 모두 null이어야 한다.
- `school_name`이 있어도 직접 입력이면 `school_code`, `school_kind`는 둘 다 null일 수 있다.

**RLS** (대상 role: `authenticated`)

| 동작 | 조건 |
| --- | --- |
| select | `id = auth.uid()` (본인 row만) |
| insert | `id = auth.uid()` |
| update | `id = auth.uid()` (id 변경 불가) |
| delete | 정책 없음 → 차단 (`auth.users` 삭제 시 cascade로만 삭제) |

다른 사용자의 프로필 공개 조회는 `public_profiles` 뷰(아래 티치톡 항목)로 한다.

### `subjects`

과목 검색용 고정 목록. 마이그레이션 시드로만 채운다(교육과정 과목 + 대학 전공 기초 약 50개).

| 컬럼 | 타입 | 제약 | 설명 |
| --- | --- | --- | --- |
| `id` | uuid | PK, default `gen_random_uuid()` | |
| `name` | text | not null, unique, 1~50자, 앞뒤 공백 불가 (`subjects_name_check`) | 과목명 |
| `created_at` | timestamptz | not null, default `now()` | |

**RLS**: `authenticated` 전체 select 허용. insert/update/delete 정책 없음 → 차단.

### `lessons`

수업 1건. 과목은 목록에 없는 직접 입력도 허용하므로 `subject_name`은 자유 텍스트이며 `subjects`와 외래키로 묶지 않는다.

| 컬럼 | 타입 | 제약 | 설명 |
| --- | --- | --- | --- |
| `id` | uuid | PK, default `gen_random_uuid()` | 수업 ID |
| `user_id` | uuid | not null, `auth.users(id)` 참조, on delete cascade | 소유자 |
| `subject_name` | text | not null, 1~50자, 앞뒤 공백 불가 (`lessons_subject_name_check`) | 과목명 (자유 텍스트) |
| `ai_student` | `ai_student` | null 허용 | 선택한 AI 학생. 선택 전에는 null |
| `status` | `lesson_status` | not null, default `setup` | 수업 상태 |
| `started_at` | timestamptz | null 허용 | 라이브 시작 시각 (`sessions/start`) |
| `ended_at` | timestamptz | null 허용 | 종료 시각 (`sessions/end`) |
| `duration_sec` | integer | null 허용, 0 이상 | 수업 시간(초). 리포트 "1:32:48" |
| `used_hint` | boolean | not null, default `false` | 힌트 사용 여부 |
| `created_at` | timestamptz | not null, default `now()` | |
| `updated_at` | timestamptz | not null, default `now()` | update 트리거(`set_updated_at`)로 갱신 |

**인덱스**: `lessons_user_id_created_at_idx` (`user_id`, `created_at desc`) — 내 수업 목록.

**RLS** (대상 role: `authenticated`): select / insert / update / delete 모두 `user_id = auth.uid()` (insert·update는 with check도 동일).

**컬럼 권한** (`20261205000000_restrict_lesson_columns.sql`): RLS는 소유자만 검사하므로, `authenticated`의 table-level insert/update를 회수하고 필요한 컬럼만 열었다. service_role은 영향 없다. `anon`의 insert/update 권한도 `lessons`, `lesson_materials`, `lesson_memos` 세 테이블 모두에서 회수했다(Supabase 기본 권한이었고 RLS가 막고 있었다).

| 동작 | 허용 컬럼 |
| --- | --- |
| insert | `user_id`, `subject_name`, `ai_student` |
| update | 없음 (현재 앱이 수업을 수정하지 않는다. 필요해지면 새 마이그레이션으로 컬럼을 연다) |

`status`, `started_at`, `ended_at`, `duration_sec`, `used_hint`는 서버(Edge Function)만 쓴다.

### `lesson_materials`

수업 자료 파일 메타데이터. 실제 파일은 `lesson-materials` 버킷에 있다.

| 컬럼 | 타입 | 제약 | 설명 |
| --- | --- | --- | --- |
| `id` | uuid | PK, default `gen_random_uuid()` | |
| `lesson_id` | uuid | not null, `lessons(id)` 참조, on delete cascade | 소속 수업 |
| `user_id` | uuid | not null, `auth.users(id)` 참조, on delete cascade | 소유자 |
| `file_path` | text | not null, `{user_id}/{lesson_id}/` 로 시작해야 하고 `..` 경로 구간과 `%2e`를 포함할 수 없음 (`lesson_materials_file_path_check`) | Storage 경로 |
| `file_name` | text | not null, 1~255자 | 원본 파일명 |
| `mime_type` | text | not null, `application/pdf` / `image/png` / `image/jpeg` | |
| `size_bytes` | bigint | not null, 1 ~ 33,554,432 (32MB) | 파일 크기 |
| `note` | text | null 허용, 최대 200자 | 자료마다 쓰는 범위 메모 (예: "자료구조 PPT 105P ~ 118P") |
| `processing_status` | `material_status` | not null, default `pending` | 처리 상태 |
| `processing_error` | text | null 허용 | `failed`일 때 이유 (`materials` 함수가 기록) |
| `created_at` | timestamptz | not null, default `now()` | |

**인덱스**: `lesson_materials_lesson_id_idx` (`lesson_id`), `lesson_materials_user_id_idx` (`user_id`).

**수업당 자료 최대 5개**

- 트리거 `lesson_materials_limit` (함수 `enforce_lesson_materials_limit`)가 insert 전, 그리고 `lesson_id`가 바뀌는 update 전에 해당 수업의 기존 자료 수를 센다. 이미 5개면 6번째는 거부한다.
- 에러: SQLSTATE `23514` (`check_violation`), 메시지 `A lesson can have at most 5 materials (lesson_id: <uuid>)`.
- 같은 수업에 동시에 insert해도 한도를 넘지 않도록 수업 단위 advisory lock으로 직렬화한다.

**RLS** (대상 role: `authenticated`)

| 동작 | 조건 |
| --- | --- |
| select | `user_id = auth.uid()` |
| insert | `user_id = auth.uid()` **그리고** `lesson_id`의 수업 소유자가 본인 |
| update | `user_id = auth.uid()` (바꾼 뒤에도 본인 수업이어야 함) |
| delete | `user_id = auth.uid()` |

**컬럼 권한** (`20261205000000_restrict_lesson_columns.sql`): `processing_status`, `processing_error`는 서버(Edge Function)만 쓴다. 앱이 직접 바꾸면 처리를 건너뛰거나 재처리를 반복해 AI 비용이 늘 수 있어, `authenticated`의 table-level insert/update를 회수하고 컬럼만 열었다.

| 동작 | 허용 컬럼 |
| --- | --- |
| insert | `lesson_id`, `user_id`, `file_path`, `file_name`, `mime_type`, `size_bytes`, `note` |
| update | `note` |

### `material_chunks`

수업 자료에서 뽑은 글 조각과 임베딩. `materials` 함수가 service role로 쓰고, 앱은 읽기만 한다(수업 중 교재 보기).

| 컬럼 | 타입 | 제약 | 설명 |
| --- | --- | --- | --- |
| `id` | bigint | PK, identity | |
| `material_id` | uuid | not null, `lesson_materials(id)` 참조, on delete cascade | 원본 자료 |
| `lesson_id` | uuid | not null, `lessons(id)` 참조, on delete cascade | 수업 단위 검색용 |
| `user_id` | uuid | not null, `auth.users(id)` 참조, on delete cascade | 소유자 |
| `page` | integer | not null, 1 이상 | 원본 쪽 번호 |
| `chunk_index` | integer | not null, `(material_id, chunk_index)` 유니크 | 자료 안 순서 |
| `content` | text | not null, 1~4000자 | 글 조각 (약 800자) |
| `embedding` | `extensions.vector(1536)` | null 허용 | `text-embedding-3-small` 임베딩 |
| `created_at` | timestamptz | not null, default `now()` | |

**인덱스**: `material_chunks_lesson_id_idx` (`lesson_id`, `page`, `chunk_index`), `material_chunks_embedding_idx` (hnsw, cosine).

**RLS**: select만 `user_id = auth.uid()`. insert/update/delete 정책 없음 → 앱은 쓰기 불가(service role만).

### `material_concepts`

수업 자료의 핵심 개념(최대 12개). 리포트가 개념마다 정확·모호·누락·오개념을 판정하는 기준.

| 컬럼 | 타입 | 제약 | 설명 |
| --- | --- | --- | --- |
| `id` | uuid | PK | |
| `lesson_id` | uuid | not null, `lessons(id)` 참조, on delete cascade | |
| `material_id` | uuid | null 허용, `lesson_materials(id)` 참조 | 현재는 수업 단위로 뽑아 null |
| `user_id` | uuid | not null | 소유자 |
| `name` | text | not null, 1~100자 | 개념명 |
| `definition` | text | not null | 자료 기준 정의 |
| `source_text` | text | null 허용 | 근거 문장 인용 |
| `page` | integer | null 허용 | 근거 쪽 |
| `elements` | jsonb | not null, default `[]` | 개념 카드의 필수 요소 2~4개 `[{id, text, source_text, page}]`. `source_text`는 교재에 실제로 있는 문장. 카드 도입 전 개념은 `[]`(리포트가 `definition`을 요소 1개로 본다) |
| `misconceptions` | jsonb | not null, default `[]` | 자주 하는 오개념 1~2개 `[{text}]` |
| `sort_order` | integer | not null, default 0 | 중요도 순서 |
| `created_at` | timestamptz | not null, default `now()` | |

**RLS**: select만 `user_id = auth.uid()`. 쓰기는 service role만.

### `lesson_questions`

AI 학생 질문 1개 = 1행 = 리포트 질문 타임라인 한 칸. `sessions` 함수만 쓴다.

| 컬럼 | 타입 | 제약 | 설명 |
| --- | --- | --- | --- |
| `id` | uuid | PK | |
| `lesson_id` | uuid | not null, `lessons(id)` cascade, `(lesson_id, seq)` 유니크 | |
| `user_id` | uuid | not null | 소유자 |
| `seq` | integer | not null, 1 이상 | 질문 순서 (최대 12) |
| `text` | text | not null | 질문 |
| `concept` | text | null 허용 | 겨냥한 개념 |
| `asked_at_sec` | integer | not null, 0 이상 | 수업 시작 기준 초 |
| `result` | `question_result` | not null, default `pending` | 리포트 생성 시 `solved`/`blocked`로 확정 |
| `my_answer` | text | null 허용 | 사용자 답 (수업 중엔 원문, 리포트 후엔 요약) |
| `hint_used` | boolean | not null, default `false` | |
| `created_at` | timestamptz | not null, default `now()` | |

**RLS**: select만 본인. 쓰기는 service role.

### `lesson_utterances`

수업 대화 전체(사용자 STT + AI 학생 대사). 리포트와 숏폼의 원본. `sessions` 함수만 쓴다.

| 컬럼 | 타입 | 제약 | 설명 |
| --- | --- | --- | --- |
| `id` | bigint | PK, identity | 발화 순서 |
| `lesson_id` | uuid | not null, cascade | |
| `user_id` | uuid | not null | |
| `speaker` | `utterance_speaker` | not null | |
| `text` | text | not null | |
| `start_sec` | integer | not null, 0 이상 | 수업 시작 기준 초 |
| `end_sec` | integer | null 허용 | |
| `question_id` | uuid | null 허용, `lesson_questions(id)` set null | 이 발화가 답한/만든 질문 |
| `audio_path` | text | null 허용 | `lesson-audio` 버킷 경로 |
| `speech_start_ms` | int | null 허용 | 녹음 파일 안 목소리 시작(ms). 앱이 마이크 음량으로 측정 |
| `speech_end_ms` | int | null 허용 | 목소리 끝(ms). 둘 다 null이거나 둘 다 있음(시작 < 끝) |
| `created_at` | timestamptz | not null | |

**인덱스**: `lesson_utterances_lesson_id_idx` (`lesson_id`, `id`). **RLS**: select만 본인.

### `lesson_memos`

수업당 메모 1개(REQ-30). 앱이 직접 저장한다.

| 컬럼 | 타입 | 제약 | 설명 |
| --- | --- | --- | --- |
| `lesson_id` | uuid | PK, `lessons(id)` cascade | |
| `user_id` | uuid | not null | |
| `mode` | `memo_mode` | not null, default `handwriting` | 마지막으로 쓴 탭 |
| `strokes` | jsonb | not null, 배열 | 손글씨 `[{id, color, width, points:[{x,y}]}]` |
| `text` | text | not null, 5000자 이하 | 키보드 메모 |
| `updated_at` | timestamptz | not null | `set_updated_at` 트리거 |

**RLS**: select 본인, insert·update는 본인 + 본인 수업일 때(update도 `with check`로 수업 소유를 다시 확인). delete 없음.

**컬럼 권한** (`20261205000000_restrict_lesson_columns.sql`): `authenticated`는 `lesson_id`, `user_id`, `mode`, `strokes`, `text`만 insert/update할 수 있다(`updated_at`은 트리거). 앱의 upsert는 payload의 모든 컬럼을 update 대상으로 삼으므로 `lesson_id`, `user_id`도 열려 있고, 정책의 `with check`가 본인 수업만 가리키게 한다.

### `lesson_reports`

AI 분석 리포트(비동기 job, 수업당 1개).

| 컬럼 | 타입 | 제약 | 설명 |
| --- | --- | --- | --- |
| `lesson_id` | uuid | PK, `lessons(id)` cascade | |
| `user_id` | uuid | not null | |
| `status` | `lesson_report_status` | not null, default `pending` | |
| `understanding` | integer | 0~100, `done`이면 필수 | AI 학생 이해도 |
| `unit_title` | text | null 허용 | 교재로 추정한 단원명 |
| `concept_results` | jsonb | not null, default `[]` | `[{concept, status, reason, evidence, elements}]`, status = correct/vague/missing/misconception(요소 판정에서 코드가 계산), `elements` = `[{id, text, verdict, quote}]`, verdict = correct/wrong/absent. 안 말한 개념도 `missing`으로 들어간다. `understanding`은 다룬 개념(요소 중 `absent`가 아닌 것이 있는 개념)만으로 계산 |
| `weak_concepts` | jsonb | not null, default `[]` | 부족한 개념 카드 최대 2개 `[{concept, feedback, needs_review, evidence}]` |
| `summary` | text | null 허용 | 한 문장 총평 |
| `model` | text | null 허용 | 생성 모델 |
| `error` | text | null 허용 | `failed` 이유 |
| `created_at` / `updated_at` | timestamptz | not null | |

**RLS**: select만 본인. 쓰기는 service role.

### 티치톡 테이블 (`20261202000100_create_shortform_tables.sql`)

| 테이블 | 핵심 컬럼 | 클라이언트 권한 (RLS) |
|---|---|---|
| `shortforms` | `lesson_id`(unique, 수업당 1개), `user_id`, `title`, `subject_name`, `unit_name`, `ai_student`, `ai_generated`, `status`, `target_duration_sec`(30~60, 기본 45), `duration_sec`, `script`, `creatomate_render_id`, `video_path`, `thumbnail_path`, `error_code`, `like_count`, `comment_count`, `published_at` | select: 본인 것, 또는 `status='ready'` + `visibility='public'` + 차단 관계 없음. 본인은 `title`/`is_pinned`/`visibility` update와 delete 가능. insert와 그 외 컬럼 update는 Edge Function(service role)만 |
| `shortform_likes` | PK(`shortform_id`,`user_id`) | 본인 행 select/insert/delete. `ready` 숏폼에만 insert |
| `shortform_saves` | PK(`shortform_id`,`user_id`) | 〃 |
| `shortform_comments` | `shortform_id`, `user_id`, `body`(1~500자, 앞뒤 공백 불가) | 보이는 숏폼의 댓글 select, 본인 insert/delete |
| `follows` | PK(`follower_id`,`followee_id`), 자기 자신 금지 | 관계 당사자 select, 팔로워 본인 insert/delete |
| `user_blocks` | PK(`blocker_id`,`blocked_id`), 자기 자신 금지 | 차단한 본인만 select/insert/delete |
| `content_reports` | `reporter_id`, `target_type`, `target_id`, `reason`(1~500자), `status`; (reporter, target) unique | insert만(본인, `open`) |

- `shortforms.like_count` / `comment_count`는 `shortform_likes` / `shortform_comments`의 insert/delete 트리거(`bump_shortform_like_count`, `bump_shortform_comment_count`, security definer)가 갱신한다.
- `ready` 상태는 `video_path`와 `published_at`이 있어야 한다(`shortforms_ready_check`).
- 피드 인덱스: `shortforms_feed_idx` (`published_at desc, id desc`, `status='ready'` 부분 인덱스). 차단한 사용자의 글 제외는 `has_block_with` 기반 RLS와 `get_teachtok_feed`에서 처리한다.

- 차단 (`20261202100000_add_teachtok_feed_and_blocking.sql`): `has_block_with(other)`(security definer)가 내가 차단했거나 나를 차단한 관계를 판정한다. `shortforms`·`shortform_comments` select 정책이 이를 써서 상대방의 영상·댓글을 숨기고(본인 행은 제외), 차단한 사용자의 영상에는 댓글을 달 수 없다. `user_blocks` insert 시 트리거(`remove_follows_on_block`)가 양방향 `follows`를 지운다.
- 신고: `content_reports`는 (신고자, 대상) 중복 시 `23505`가 난다. 앱은 이미 신고한 것으로 보고 성공 처리한다.
- `get_teachtok_feed(p_tab, p_limit, p_offset)`: 피드 한 페이지(security invoker라 RLS·차단 필터 적용). `p_tab`은 `recommended`(최신) / `popular`(좋아요순) / `school`(같은 학교) / `following`. 한 번에 최대 30개. `feed` Edge Function이 호출한다.

- 답글: `shortform_comments.parent_id`(같은 숏폼의 최상위 댓글만 가능, 한 단계). 규칙은 `check_comment_parent` 트리거가 지키고, 어기면 `23514`가 난다. 답글도 `comment_count`에 포함된다.
- `get_shortform_comments(p_shortform_id)`: 보이는 댓글을 오래된 순으로 최대 500개(작성자 닉네임, `is_author` 포함). security invoker라 차단 숨김이 적용된다. 앱이 `supabase.rpc`로 직접 호출한다.
- `get_teachtok_profile(p_user_id)`: 프로필 머리말(닉네임, 아바타, 학교·학년, 팔로워/팔로잉/받은 좋아요 수, 내가 팔로우 중인지, 같이 아는 팔로워 최대 2명 + 총 수). 팔로우 행은 당사자만 볼 수 있어서 security definer로 집계값만 돌려준다. 대상이 없거나 나를 차단했으면 행이 없다. 영상 목록은 `shortforms`를 직접 select 한다.

- 내 영상 관리 (`20261202300000_add_shortform_pin_visibility_and_liked_list.sql`): `shortforms.is_pinned`(프로필 맨 위 고정), `shortforms.visibility`(`public` / `private`). `private`은 본인에게만 보인다(피드, 프로필, 댓글, 좋아요 모두 `shortforms` select 정책을 따른다). 본인 행만 `title`, `is_pinned`, `visibility`를 update 할 수 있고(다른 컬럼은 권한 없음 `42501`), 본인 행만 delete 할 수 있다. delete는 좋아요·저장·댓글을 함께 지우지만 `shortforms` 버킷의 파일은 지우지 않으므로 서버 작업으로 정리해야 한다.
- `get_my_liked_shortforms(p_limit, p_offset)`: 내가 좋아요한 영상을 최근 좋아요 순으로(최대 60개). 숨겨진(차단, 비공개) 영상은 빠진다. 좋아요 탭은 본인만 볼 수 있다.

### `public_profiles` (뷰)

다른 사용자의 공개 프로필: `id`, `nickname`, `avatar`, `avatar_url`, `school_name`. `authenticated`만 select 가능. 뷰 소유자 권한으로 실행되어 `profiles`의 본인 행 RLS를 우회한다(노출 컬럼은 위 5개뿐).

- **읽기 전용**: `authenticated`에는 SELECT만 있다. `20261205200000_restrict_public_profiles_grants.sql` 이전에는 Supabase 기본 권한 때문에 INSERT/UPDATE/DELETE 등도 열려 있어, 단순 뷰의 자동 갱신으로 다른 사용자의 `profiles`를 바꿀 수 있었다. anon·public 권한은 없다.
- **`school_name` 공개**: 로그인한 모든 사용자에게 `school_name`이 노출된다. 앱의 프로필 편집 화면에는 "학교 공개" 토글(`school_public`)이 있지만 아직 서버에 저장되지 않으므로 이 뷰는 그 값을 따르지 않는다. 토글을 지원하려면 `profiles`에 공개 여부 컬럼을 추가하고 뷰에서 `school_name`을 가려야 한다.

## Storage

### `avatars` 버킷 (프로필 사진)

| 항목 | 값 |
| --- | --- |
| 공개 여부 | public (URL로 누구나 읽기 가능) |
| 경로 규칙 | `{user_id}/avatar.jpg` |
| 파일 크기 | 최대 2MB |
| MIME 타입 | `image/jpeg`, `image/png`, `image/webp` |

`storage.objects` RLS (대상 role: `authenticated`, 조건: 첫 폴더 이름 = `auth.uid()`)

| 정책 | 동작 |
| --- | --- |
| `avatars_select_own` | 본인 폴더 조회 (upsert에 필요) |
| `avatars_insert_own` | 본인 폴더에 업로드 |
| `avatars_update_own` | 본인 폴더 파일 수정(덮어쓰기) |
| `avatars_delete_own` | 본인 폴더 파일 삭제 |

- 폴더 이름만 검사하며 파일명(`avatar.jpg`)과 확장자는 DB가 강제하지 않는다. 클라이언트가 규칙을 지킨다.
- anon용 select 정책이 없으므로 Storage API로 다른 사용자의 폴더 목록(user id)을 나열할 수 없다. 파일 URL을 알면 public 버킷이라 읽을 수 있다.
- 업로드 후 `profiles.avatar_url`에 공개 URL을 저장한다. 같은 경로를 덮어쓰면 URL이 같으므로 캐시 우회용 쿼리 문자열(`?v=`)은 앱에서 붙인다.

### `lesson-materials` 버킷 (수업 자료)

| 항목 | 값 |
| --- | --- |
| 공개 여부 | **private** (서명 URL 또는 정책을 통과한 접근만 가능) |
| 경로 규칙 | `{user_id}/{lesson_id}/{파일명}` |
| 파일 크기 | 파일당 최대 32MB (`materials` 함수가 읽을 수 있는 한도와 같다) |
| MIME 타입 | `application/pdf`, `image/png`, `image/jpeg` |

`storage.objects` RLS (대상 role: `authenticated`, 조건: 첫 폴더 이름 = `auth.uid()`)

| 정책 | 동작 |
| --- | --- |
| `lesson_materials_storage_select_own` | 본인 폴더 조회 |
| `lesson_materials_storage_insert_own` | 본인 폴더에 업로드 |
| `lesson_materials_storage_update_own` | 본인 폴더 파일 수정 |
| `lesson_materials_storage_delete_own` | 본인 폴더 파일 삭제 |

- 폴더 이름(첫 번째)만 검사한다. `lesson_id` 폴더가 실제 본인 수업인지, 파일명이 규칙에 맞는지는 Storage 정책이 강제하지 않는다. 대신 `lesson_materials.file_path` 제약이 `{user_id}/{lesson_id}/` 접두사를 강제한다.
- 업로드 후 `lesson_materials` row를 insert한다. 수업당 6번째 자료는 DB 트리거가 막지만 Storage 업로드 자체는 막지 않으므로, 앱은 업로드 전에 개수를 확인하고 insert 실패 시 올린 파일을 삭제해야 한다.

### `shortforms` 버킷 (티치톡 영상)

- 비공개. 경로: `{user_id}/{shortform_id}/video.mp4`, `{user_id}/{shortform_id}/thumbnail.jpg`. 100MB, `video/mp4` / `image/jpeg`.
- 클라이언트는 본인 폴더만 select 가능. 업로드는 Edge Function(service role)이 하고, 피드의 `video_url`은 서명 URL(60분)로 내려준다.

### `lesson-audio` 버킷 (수업 녹음)

| 항목 | 값 |
| --- | --- |
| 공개 여부 | private |
| 경로 규칙 | `{user_id}/{lesson_id}/{start_sec 5자리}.{ext}` |
| 파일 크기 | 최대 25MB |
| MIME 타입 | `audio/m4a`, `audio/x-m4a`, `audio/mp4`, `audio/mpeg`, `audio/aac`, `audio/wav`, `audio/webm` |

- 업로드는 `sessions/turn`이 service role로 한다. 사용자 정책은 본인 폴더 select(`lesson_audio_storage_select_own`)만 있다(숏폼 미리듣기용).

## 함수

### `is_nickname_available(p_nickname text) → boolean`

- 닉네임 사용 가능 여부. 대소문자·앞뒤 공백을 무시하고 비교한다.
- 다른 사용자가 쓰는 닉네임이면 `false`. 호출자 본인의 현재 닉네임은 `true`(프로필 수정용).
- `null`/빈 문자열은 `false`. 길이 등 형식 검증은 `profiles` 제약이 담당한다(insert/update 시 검증).
- `security definer`, `search_path = ''`. `authenticated`만 실행 가능(`public`, `anon` 권한 회수).

### `set_updated_at() → trigger`

`updated_at`을 `now()`로 갱신하는 공용 트리거 함수. `profiles`, `lessons`에 연결돼 있다.

### `match_material_chunks(p_lesson_id uuid, p_query_embedding vector(1536), p_match_count int = 4) → table`

- 한 수업의 `material_chunks`에서 코사인 유사도가 높은 순으로 최대 `p_match_count`개(1~20)를 돌려준다. 반환: `id`, `material_id`, `page`, `content`, `similarity`.
- `security invoker`: RLS가 그대로 적용돼 본인 조각만 검색된다. `authenticated`, `service_role`만 실행 가능.

### `enforce_lesson_materials_limit() → trigger`

`lesson_materials`의 수업당 5개 제한을 검사하는 트리거 함수. 자세한 동작은 `lesson_materials` 항목 참고.

### `bump_shortform_like_count()` / `bump_shortform_comment_count()` → trigger

좋아요·댓글 수 카운터 갱신 트리거 함수. `security definer`, `search_path = ''`, 클라이언트 실행 권한 없음.
