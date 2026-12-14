# API 명세서

> 작성 중 — 구현된 엔드포인트부터 추가한다.

## 공통

- Base URL: `https://<project-ref>.supabase.co/functions/v1`
- 인증: `Authorization: Bearer <사용자 access token>` (JWT 검증 켜짐)
- 에러 응답 형식:

```json
{ "error": { "code": "string", "message": "string", "details": null } }
```

## Edge Functions

| 함수 | 상태 |
| --- | --- |
| `schools` | 구현됨 |
| `feed` | 구현됨 (티치톡 피드) |
| `materials` | 구현됨 |
| `sessions` | 구현됨 |
| `shorts` | 구현됨 (하이라이트 숏폼 생성) |
| `creatomate-webhook` | 구현됨 (렌더 완료 수신) |

---

## `schools` — 학교 검색

NEIS Open API(학교기본정보)로 중학교·고등학교를 검색한다. 온보딩의 학교 선택용.
NEIS 키는 서버 시크릿(`NEIS_API_KEY`)에만 있고 앱으로 내려가지 않는다.

### 요청

`GET /schools?q=<검색어>` 또는 `POST /schools` + `{ "q": "<검색어>" }`

| 필드 | 타입 | 필수 | 설명 |
| --- | --- | --- | --- |
| `q` | string | O | 학교 이름 일부. 앞뒤 공백 제거 후 2~50자 |

### 응답 `200`

최대 20개. 중학교·고등학교만 포함하며 학교 이름순(가나다)으로 정렬한다.
코드가 없는 학교(설립 예정 등)는 제외한다. 결과가 없으면 빈 배열.

```json
{
  "schools": [
    {
      "school_code": "7010057",
      "school_name": "가락고등학교",
      "school_kind": "고등학교",
      "region": "서울특별시",
      "address": "서울특별시 송파구 송이로 42"
    }
  ]
}
```

| 필드 | 타입 | NEIS 필드 | 설명 |
| --- | --- | --- | --- |
| `school_code` | string | `SD_SCHUL_CODE` | 표준 학교 코드. `profiles.school_code`에 저장 |
| `school_name` | string | `SCHUL_NM` | 학교 이름 |
| `school_kind` | string | `SCHUL_KND_SC_NM` | `중학교` 또는 `고등학교`. `profiles.school_kind`에 저장 |
| `region` | string \| null | `LCTN_SC_NM` | 시도 |
| `address` | string \| null | `ORG_RDNMA` | 도로명 주소 |

결과 없음:

```json
{ "schools": [] }
```

### 에러

| status | code | 상황 |
| --- | --- | --- |
| 400 | `invalid_query` | `q`가 없거나 2자 미만 / 50자 초과 |
| 400 | `invalid_request` | POST 본문이 JSON이 아님 |
| 401 | — | 로그인하지 않음 (Supabase 게이트웨이가 반환) |
| 405 | `method_not_allowed` | GET/POST 외 메서드 |
| 502 | `upstream_error` | NEIS 오류, HTTP 오류, 예상 밖 응답 |
| 502 | `upstream_timeout` | NEIS 응답 5초 초과 |
| 500 | `server_misconfigured` | `NEIS_API_KEY` 미설정 |

```json
{ "error": { "code": "invalid_query", "message": "q must be at least 2 characters" } }
```

```json
{ "error": { "code": "upstream_timeout", "message": "School search is unavailable" } }
```

### 비고

- 학교를 목록에서 못 찾으면 앱은 `school_name`만 직접 입력하고 `school_code` / `school_kind`는 null로 저장한다.

---

## `feed` — 티치톡 피드

티치톡 피드 한 페이지를 돌려준다. 영상은 비공개 버킷(`shortforms`)에 있어 1시간짜리 서명 URL로 내려준다.
차단한 사용자(또는 나를 차단한 사용자)의 영상은 제외된다.

### 요청

`GET /feed?tab=<tab>&limit=<n>&offset=<n>` (로그인 필요)

| 파라미터 | 기본값 | 설명 |
| --- | --- | --- |
| `tab` | `recommended` | `recommended`(최신) / `popular`(좋아요순) / `school`(같은 학교) / `following` |
| `limit` | 10 | 1~30 |
| `offset` | 0 | 0~10000 |

### 응답 `200`

```json
{
  "items": [
    {
      "id": "uuid",
      "title": "string",
      "video_url": "https://... | null",
      "thumbnail_url": "https://... | null",
      "duration_sec": 45,
      "ai_generated": true,
      "subject_name": "생명과학Ⅰ",
      "unit_name": "string | null",
      "ai_student": "chorongi | null",
      "author": { "id": "uuid", "nickname": "string", "avatar": "string" },
      "like_count": 0,
      "comment_count": 0,
      "viewer": { "liked": false, "saved": false, "following": false },
      "published_at": "ISO-8601"
    }
  ],
  "next_offset": 10
}
```

`next_offset`이 `null`이면 마지막 페이지다.

### 에러

| status | code | 상황 |
| --- | --- | --- |
| 400 | `invalid_request` | 알 수 없는 `tab`, 잘못된 `limit`/`offset` |
| 401 | `unauthorized` | 로그인 필요 |
| 405 | `method_not_allowed` | GET이 아님 |

---

## `materials` — 수업 자료 처리 (비동기 job)

수업 자료(PDF·PNG·JPG)에서 글자를 뽑아 개념 단위로 나누고 임베딩을 저장한다. AI 학생 질문·힌트·리포트가 이 결과를 교재 근거로 검색한다(RAG).
수업을 만든 직후(`lesson_materials` insert 이후) 앱이 한 번 호출한다. 다시 호출해도 `pending`/`failed` 자료만 처리하므로 안전하다.

### 요청

`POST /materials`

```json
{ "lesson_id": "uuid" }
```

| 필드 | 타입 | 필수 | 설명 |
| --- | --- | --- | --- |
| `lesson_id` | uuid | O | 본인 수업 ID |

### 응답 `202` (처리 시작) / `200` (처리할 자료 없음)

```json
{
  "lesson_id": "uuid",
  "started": true,
  "materials": [{ "id": "uuid", "processing_status": "processing" }]
}
```

- `202`: `pending`/`failed` 자료를 `processing`으로 바꾸고 백그라운드에서 처리한다. 응답은 바로 온다.
- `200` + `started: false`: 처리할 자료가 없다(이미 `processing`/`done`). 업로드 후 5분이 지나도 `processing`인 자료는 멈춘 것으로 보고 다시 처리한다.
- 진행 상황은 앱이 `lesson_materials.processing_status`를 직접 조회한다(RLS). 완료 `done`, 실패 `failed`(+`processing_error`).

### 개념 생성 단계 `step: "concepts"`

```json
{ "lesson_id": "uuid", "step": "concepts" }
```

핵심 개념(`material_concepts`) 만들기는 청크 처리와 **별도 요청**이다. 긴 교재는 청크 저장만 약 120초가 걸려 같은 요청(150초 제한) 안에서 이어 하면 중간에 끊기기 때문이다.

- 자동: 교재 처리가 끝나면 함수가 같은 엔드포인트에 `step: "concepts"`로 자기 자신을 다시 호출한다(요청의 `Authorization`을 그대로 전달, 주소는 `SUPABASE_URL`). 새 요청이 새 150초를 받는다. 이 호출이 실패해도 교재 상태(`processing_status`)는 바뀌지 않고, 서버 로그에 lesson_id와 상태코드가 남는다.
- 수동(재시도): 앱이나 운영자가 직접 호출해도 된다. 교재가 모두 `done`이어도 실행된다.
- `202` + `started: true`: 저장된 청크가 있어 개념 생성을 백그라운드로 시작했다. 결과는 `material_concepts`에서 읽는다.
- `200` + `started: false`: 이 수업에 청크가 없어 아무것도 하지 않았다.
- `step` 값이 `"concepts"`가 아니면 `400 invalid_step`.
- 새 개념을 모두 만든 뒤에 저장하고, 그 다음 이전 개념을 지운다. 중간에 끊기거나 겹쳐 돌아도 개념이 0개로 남지 않는다. 생성 결과가 0개면 기존 개념을 그대로 둔다.

### 처리 순서

1. Storage `lesson-materials`에서 파일을 읽는다.
2. 함수 안에서는 파일을 파싱하지 않는다(Edge Function CPU 제한). PDF는 OpenAI Files(`purpose=user_data`)로 올려 모델이 쪽별로 옮겨 적고, 이미지는 서명 URL로 넘긴다. 파일당 32MB까지, 쪽 범위가 없으면 앞 30쪽까지. 읽은 뒤 OpenAI 파일은 지운다.
3. `note`에 쪽 범위가 있으면("105P ~ 118P", "3~5쪽", "p.10-20") 그 쪽만 남긴다. 범위에 맞는 쪽이 없으면 전체를 쓴다.
4. 쪽을 넘지 않게 약 800자 단위로 나누고(자료당 최대 300개) 임베딩(`text-embedding-3-small`, 1536차원)과 함께 `material_chunks`에 저장한다. 재시도 시 기존 조각은 지운다.
5. (별도 요청 `step: "concepts"`) 수업의 모든 조각에서 핵심 개념(최대 12개)을 뽑아 `material_concepts`를 다시 만든다. 개념마다 필수 요소 2~4개(교재 근거 문장 `source_text` + `page`)와 자주 하는 오개념 1~2개를 함께 만든다(`temperature` 0). 근거 문장이 교재 텍스트에 없는 요소는 버리고, 요소가 2개 미만인 개념은 제외한다.

### 에러

| status | code | 상황 |
| --- | --- | --- |
| 400 | `invalid_request` | 본문이 JSON이 아님 |
| 400 | `invalid_lesson_id` | `lesson_id`가 uuid가 아님 |
| 401 | — | 로그인하지 않음 |
| 404 | `lesson_not_found` | 없는 수업이거나 다른 사용자의 수업 |
| 405 | `method_not_allowed` | POST 외 메서드 |

처리 중 실패는 응답이 아니라 `lesson_materials.processing_error`에 남는다.

| `processing_error` | 상황 |
| --- | --- |
| `Could not read the uploaded file` | Storage에서 파일을 못 읽음 |
| `Files over 32MB cannot be read. Split the PDF or set a page range` | 32MB 초과 파일 |
| `No readable text in this file` | 글자를 하나도 못 뽑음 |
| `AI is unavailable` | OpenAI 오류·시간 초과 |
| `Processing failed` | 그 밖의 오류 |

---

## `sessions` — 가르치기 라이브 · AI 분석 리포트

한 함수 안에 경로 5개가 있다. 모두 `POST`, 로그인 필수. 다른 사용자의 수업은 `404 lesson_not_found`.
앱 호출 예: `supabase.functions.invoke('sessions/turn', { body })`.

| 경로 | 언제 | 하는 일 |
| --- | --- | --- |
| `/sessions/start` | READY 카운트다운 끝 | 수업을 `live`로, 시작 시각 기록 |
| `/sessions/turn` | 사용자가 설명을 한 덩어리 마칠 때마다 | STT → 교재 검색 → AI 학생 반응 |
| `/sessions/hint` | 힌트 버튼 | 설명 방향 힌트, 힌트 사용 기록 |
| `/sessions/nudge` | 수업 시작 직후 · 사용자가 한참 조용할 때 | AI 학생이 먼저 질문 |
| `/sessions/end` | 종료 팝업 "끝내기" | 수업 저장, 리포트 생성 시작 (비동기) |
| `/sessions/report` | 수업 종료 화면에서 반복 조회 | 리포트 상태, 완료되면 리포트 |

수업당 AI 학생 질문은 12개(`planned_questions`)다.

**수업 상태 `state`** — `start`, `turn`(무시된 조각 제외), `nudge` 응답에 함께 온다. 앱은 이 값만 보고 화면을 그린다.

```json
{ "phase": "asking", "asked": 3, "planned": 12 }
```

| `phase` | 의미 | 앱 표시 |
| --- | --- | --- |
| `asking` | 답을 기다리는 질문이 있음 | 질문 말풍선 |
| `listening` | 기다리는 질문 없음, 사용자가 설명하는 중 | 말풍선 없음 |
| `finished` | 12개를 다 묻고 모두 답함 | 수업 종료 안내 ("끝내기"를 누르게 함) |

### `POST /sessions/start`

```json
{ "lesson_id": "uuid" }
```

응답 `200`:

```json
{ "lesson_id": "uuid", "status": "live", "started_at": "2026-12-24T10:00:00Z", "planned_questions": 12, "asked_questions": 0, "state": { "phase": "listening", "asked": 0, "planned": 12 } }
```

- `setup` → `live`. 이미 `live`면 기존 `started_at`을 그대로 돌려준다(앱 재진입).
- 수업 자료 처리(`materials`)가 아직 안 끝났어도 시작할 수 있다. 그동안은 교재 근거 없이 질문한다.

### `POST /sessions/turn`

**앱이 쓰는 방식** (`application/json`): 앱이 녹음을 `lesson-audio` 버킷의 `{user_id}/{lesson_id}/{start_sec 5자리}.{ext}`에 먼저 올리고 경로만 보낸다. `{ "lesson_id", "audio_path", "start_sec", "end_sec", "speech_start_ms"?, "speech_end_ms"? }`. 음성을 multipart로 함수에 직접 보내면 게이트웨이 방화벽(Cloudflare)이 403으로 막는 경우가 있어서다. `audio_path`가 이 수업 폴더 밖이면 `400 invalid_audio_path`, 파일이 없으면 `400 audio_not_found`. 무시된 조각의 파일은 서버가 지운다.

녹음 조각을 함수로 직접 보낼 때 (`multipart/form-data`, 예전 방식):

| 필드 | 타입 | 필수 | 설명 |
| --- | --- | --- | --- |
| `lesson_id` | uuid | O | |
| `audio` | file | O | m4a/aac/mp3/wav/webm, 25MB 이하 |
| `start_sec` | int | O | 수업 시작 기준 이 조각 시작 초 |
| `end_sec` | int | O | 이 조각 끝 초 |
| `speech_start_ms` | int | X | 녹음 파일 안에서 목소리가 시작된 지점(ms). 앱이 마이크 음량으로 잰다 |
| `speech_end_ms` | int | X | 목소리가 끝난 지점(ms). 둘 다 있을 때만 저장(`lesson_utterances.speech_*_ms`), 숏폼에서 앞뒤 무음을 잘라내는 데 쓴다 |

텍스트로 보낼 때 (`application/json`): `{ "lesson_id", "text", "start_sec", "end_sec" }` (테스트·시연 모드용)

응답 `200`:

```json
{ "transcript": "항상성은 몸 안 환경을 일정하게 유지하는 거야", "event": { "type": "question", "question": { "id": "uuid", "seq": 3, "text": "아~ 그러면 체온이 오르면 땀이 줄어드는 거죠?", "asked_at_sec": 312 } }, "state": { "phase": "asking", "asked": 3, "planned": 12 } }
```

`understood`는 다음 질문을 함께 준다(같은 LLM 호출에서 만든다). 앱은 리액션을 보여 준 뒤 바로 띄운다. 남은 질문이 없으면 `next_question`이 `null`이다.

```json
{ "transcript": "...", "event": { "type": "understood", "text": "아하! 그래서 그렇구나", "next_question": { "id": "uuid", "seq": 4, "text": "그럼 ...", "asked_at_sec": 318 } }, "state": { "phase": "asking", "asked": 4, "planned": 12 } }
```

| `event.type` | 의미 | 앱 표시 |
| --- | --- | --- |
| `listening` | 듣는 중 (설명이 짧거나 물어볼 게 없음) | 말풍선 없음 |
| `question` | 새 질문 | "선생님 저 질문 있어요!" → 질문 |
| `understood` | 대기 중인 질문이 풀림 (`text`에 리액션, `next_question`에 다음 질문 또는 `null`) | "아하! 이해했어요" → 다음 질문 |
| `retry` | 음성 인식 결과가 비었음 (REQ-22). 응답에 `"ignored": true`가 함께 오면 아래 "무시된 조각" | "다시 말해 주세요" 안내 |

**무시된 조각** — 응답 `200`: `{ "transcript": "", "ignored": true, "event": { "type": "retry" } }`

- 서버가 말소리가 없다고 판단한 조각이다. `lesson_utterances`에 저장하지 않고, 음성 파일도 올리지 않으며, AI 학생도 반응하지 않고, `my_answer`에도 붙지 않는다.
- 판단 기준(앞에서부터 하나라도 해당하면 무시):
  1. 녹음이 4KB 미만이거나 `end_sec - start_sec`가 1초 미만이면 STT를 호출하지 않는다.
  2. STT 신뢰도가 낮은 구간은 버린다. `whisper-1`이면 `no_speech_prob > 0.6`이고 `avg_logprob < -1.0`인 구간(또는 `compression_ratio > 2.4`), `gpt-4o-*-transcribe`이면 토큰 평균 `logprob < -1.0`.
  3. 인식 결과가 STT에 준 `prompt`(과목 + 핵심 개념 4개 이내)를 그대로 되풀이한 것이면 버린다.
- 기존 앱은 `event.type = retry`만 보므로 그대로 동작한다. 앱은 `ignored`가 `true`이면 "다시 말해 주세요" 안내를 띄우지 않고 조용히 넘어가는 것이 좋다(무음 조각마다 안내가 뜨는 것을 막는다).

- 음성은 `lesson-audio/{user_id}/{lesson_id}/{start_sec}.{ext}`에 저장되고 `lesson_utterances.audio_path`에 남는다(숏폼용).
- 이 설명은 가장 최근 `pending` 질문의 답으로 `my_answer`에 이어 붙는다.
- 질문은 한 번에 하나만 열려 있다. 답을 기다리는 질문이 있으면 `question`은 새 질문이 아니라 그 질문 안에서 되묻는 말이다(같은 `id`/`seq`, 질문 수 안 늘어남). 앱은 같은 `id`면 인트로 없이 문장만 바꾼다.
- 되묻기는 질문 하나에 최대 2번(`MAX_FOLLOW_UPS`, 음성·침묵 합산)이다. 다 쓰고도 설명이 부족하면 그 질문은 `blocked`(막힌 질문)가 되고 학생은 다음 질문으로 넘어간다(`question` 이벤트, 새 `id`). 상한이 없으면 맞을 때까지 되물어서 막힌 질문이 생길 수 없다.
- 12자 미만 설명은 기록만 하고 `listening`.
- AI 학생은 정답을 먼저 말하지 않는다(REQ-31). 질문은 교재 근거(`match_material_chunks` 상위 4개) 범위에서만 만든다.

### `POST /sessions/hint`

```json
{ "lesson_id": "uuid", "question_id": "uuid (선택, 없으면 가장 최근 질문)" }
```

응답 `200`: `{ "hint": "잠깐! 깐족이가 ... **대표적인 착각** ... **틀렸음**을 보여주세요.", "question_id": "uuid | null" }`

- `**굵게**` 표시가 들어 있다. 앱이 굵은 글씨로 그린다.
- AI가 실패해도 기본 힌트를 돌려준다(에러로 수업을 막지 않음).
- `lessons.used_hint`, `lesson_questions.hint_used`를 `true`로 바꾼다.

### `POST /sessions/nudge`

AI 학생이 먼저 말을 건다. 앱이 호출 시점을 정한다(카운트다운 직후 1번, 마이크가 켜진 채 15초 넘게 말이 없을 때). 다음 질문은 `turn`의 `understood`가 함께 주므로, `silence`는 예외 상황(다음 질문을 못 받았을 때 등)용이다.

```json
{ "lesson_id": "uuid", "reason": "opening" }
```

| `reason` | 동작 |
| --- | --- |
| `opening` | 아직 질문이 하나도 없을 때만, 교재의 기본 개념으로 첫 질문을 만든다. 이미 질문이 있으면 `listening` |
| `silence` | 답 안 한 질문이 있으면 그 질문을 더 쉽게 다시 묻는다(같은 질문 행, 개수 안 늘어남). 되묻기를 이미 2번 했으면 그 질문을 `blocked`로 두고 다음 질문으로 넘어간다. 없으면 새 질문 |

응답 `200`: `/sessions/turn`과 같은 `event` (`question` 또는 `listening`)와 `state`. 질문이 12개면 `listening`.

### `POST /sessions/end`

```json
{
  "lesson_id": "uuid",
  "duration_sec": 5568,
  "memo": { "mode": "handwriting", "strokes": [], "text": "" }
}
```

응답 `202`: `{ "lesson_id": "uuid", "status": "processing" }` (이미 진행 중/완료면 `200` + 그 상태)

- 수업을 `ended`로 바꾸고 `ended_at`, `duration_sec`를 저장한다. `duration_sec`가 없으면 `started_at` 기준으로 계산한다.
- `memo`가 있으면 `lesson_memos`에 저장한다.
- 리포트 생성은 백그라운드 job. `failed`였으면 다시 호출해 재시도한다.

### `POST /sessions/report`

```json
{ "lesson_id": "uuid" }
```

생성 중: `{ "lesson_id": "uuid", "status": "processing", "error": null }`
실패: `{ "lesson_id": "uuid", "status": "failed", "error": "AI is unavailable" }`
완료 `200`:

```json
{
  "lesson_id": "uuid",
  "status": "done",
  "report": {
    "subject_name": "생명과학I",
    "unit_title": "III. 항상성과 몸의 조절",
    "ai_student": "kkanjogi",
    "ai_student_name": "깐족이",
    "started_at": "2026-12-24T10:00:00Z",
    "duration_sec": 5568,
    "used_hint": true,
    "understanding": 57,
    "planned_questions": 12,
    "questions": [
      { "id": "uuid", "seq": 1, "text": "...", "asked_at_sec": 312, "result": "blocked", "my_answer": "...", "hint_used": false }
    ],
    "weak_concepts": [
      { "concept": "삼투압과 혈장 농도 조절", "feedback": "‘삼투압과 혈장 농도 조절’ 과정에서 ...", "needs_review": true, "evidence": { "page": 3, "quote": "..." } }
    ],
    "coverage": { "covered_concepts": 3, "total_concepts": 5 },
    "concept_results": [
      {
        "concept": "항상성", "status": "vague", "reason": "...", "evidence": { "page": 1, "quote": "..." },
        "elements": [
          { "id": "A", "text": "내부 환경을 일정하게 유지한다", "verdict": "correct", "quote": "사용자가 실제로 한 말" },
          { "id": "B", "text": "음성 피드백으로 조절한다", "verdict": "absent", "quote": "" }
        ]
      }
    ],
    "summary": "한 문장 총평"
  }
}
```

- `understanding`: **교사가 다룬 개념**만 기준으로 계산한다. 다룬 개념 = 요소 중 `absent`가 아닌 판정이 하나라도 있는 개념. 점수 = `correct` 요소 수 ÷ 센 요소 수 × 100(반올림). 센 요소: AI 학생이 질문한 개념은 요소 전부, 질문하지 않은 개념은 사용자가 말한 요소(`correct`/`wrong`)만. 질문이 막혔거나(`blocked`) 끝까지 답이 없던(`pending`) 개념은 설명을 안 했어도 요소 전부를 센다("N개 막혔어요"인데 100%가 나오지 않게). 예: 질문받은 '큐'(요소 2개 중 1개 맞음) + 스스로 꺼낸 '스택'(3개 중 1개만 말했고 맞음) → 2÷3 = 67. 다룬 개념이 0개면 0점이고 `summary`는 "교재와 맞닿은 설명이 없어요.". 같은 수업은 다시 열어도 같은 값(REQ-44). (개념 카드가 아예 없는 수업만 예전처럼 모델 추정치를 쓴다. 이 경우는 위 기준이 아니다.)
- `coverage`: `{ covered_concepts, total_concepts }`. `concept_results`에서 계산하며 "N개 개념 중 M개를 설명했어요" 표시에 쓴다. 저장 컬럼은 없다.
- `concept_results[].elements`: 요소별 판정 `{id, text, verdict, quote, scored}`. `scored`는 이해도 점수에 들어갔는지. `verdict`는 `correct`(교재와 같은 뜻) / `wrong`(교재와 반대·모순) / `absent`(말하지 않음). `quote`는 사용자가 실제로 한 말이며, 발화에 없는 인용이면 서버가 `absent`로 강등한다. 기존 필드만 써도 그대로 동작한다.
- 판정의 `quote`는 발화 하나 안에 글자 그대로 있어야 한다(STT 오류도 고치지 않고 그대로). 아니면 `absent`로 강등되고 함수 로그에 `report: N verdict(s) demoted ... [개념id/요소id:판정]`이 남는다. 채점 모델은 "선형↔비선형"처럼 뜻이 뒤집히는 보정을 하지 않는다.
- `concept_results[].status`는 모델이 아니라 서버 규칙으로 정한다: `wrong`이 하나라도 있으면 `misconception`, 모두 `correct`면 `correct`, 일부만 `correct`면 `vague`, 모두 `absent`면 `missing`. 응답의 `concept_results`에는 사용자가 다룬 개념만 들어간다. 안 다룬 개념은 목록에서 빼고 `coverage`의 숫자로만 보여 준다("다루지 못한 개념 N개" = `total_concepts - covered_concepts`). DB(`lesson_reports.concept_results`)에는 전부 저장된다. `weak_concepts`는 다룬 개념 중 `correct`가 아닌 것에서만 고른다.
- `concept_results[].asked`: AI 학생이 이 개념을 질문했는지(`lesson_questions.concept`와 이름 비교).
- 이해도 채점 범위: 다룬 개념만 대상. AI 학생이 질문한 개념은 요소 전부, 질문하지 않은 개념은 사용자가 말한 요소(`correct`/`wrong`)만 센다. 예외로 질문이 막힌 개념은 다루지 않았어도 요소 전부를 센다. 점수 = `correct` ÷ 센 요소 × 100.
- `concept_results[].blocked`: 이 개념 질문이 막힘·미답으로 끝났는지. 응답 목록에는 다룬 개념과 `blocked` 개념이 들어간다.
- 판정은 교사와 AI 학생의 발화를 시간순으로 모두 보고 한다(학생 발화는 맥락용, 인용 근거 아님). 같은 요소를 여러 번 말했으면 마지막 설명 기준이라 이후 정정하면 `wrong`이 아니다. 음성 인식 오류는 이후 고쳐 말했거나 문맥상 분명할 때만 보정한다. `quote`는 교사 발화 하나 안에 있어야 하고(공백·구두점 무시), 아니면 `absent`로 강등된다. "어..." 같은 필러 발화는 판정에서 제외한다.
- 카드가 없는 옛 개념은 `definition`을 요소 1개로 보고 같은 방식으로 판정한다.
- 질문 타임라인(REQ-46): `questions`를 `seq` 순서대로 그리고 `result = blocked`를 빨간 칸으로 표시한다. 칸을 누르면 `my_answer`를 보여준다.
- 설명을 하나도 안 하고 끝내면 AI 호출 없이 이해도 0으로 완료된다.

### 공통 에러

| status | code | 상황 |
| --- | --- | --- |
| 400 | `invalid_request` | 본문 형식 오류 |
| 400 | `invalid_lesson_id` | `lesson_id`가 uuid가 아님 |
| 401 | — | 로그인하지 않음 |
| 404 | `unknown_route` | `/sessions/{start,turn,hint,nudge,end,report}` 외 경로 |
| 404 | `lesson_not_found` | 없는 수업이거나 다른 사용자의 수업 |
| 404 | `report_not_found` | `/report`를 `/end` 전에 호출 |
| 405 | `method_not_allowed` | POST 외 메서드 |
| 409 | `student_not_selected` | 수업에 `ai_student`가 없음 |
| 409 | `lesson_not_live` | `/turn`, `/nudge`를 `live`가 아닌 수업에 호출 |
| 409 | `lesson_ended` | 끝난 수업을 `/start` |
| 413 | `audio_too_large` | 음성 25MB 초과 |
| 502 | `ai_error` / `ai_timeout` / `ai_rate_limited` / `ai_bad_response` | OpenAI 오류 |
| 500 | `server_misconfigured` | `OPENAI_API_KEY` 미설정 |

---

## `shorts` — 하이라이트 숏폼 생성 (비동기 job)

끝난 수업의 설명 구간을 골라 Creatomate로 세로 영상(1080×1920, mp4)을 만든다. 수업당 1개. 완성되면 `creatomate-webhook`이 영상을 `shortforms` 버킷에 저장하고 `ready`로 바꿔 티치톡 피드에 올라간다.

흐름: `selecting`(구간 선별) → `rendering`(Creatomate 렌더) → `ready` | `failed`

### `POST /shorts`

```json
{ "lesson_id": "uuid", "target_duration_sec": 45 }
```

- `target_duration_sec`: 30~60 정수, 생략하면 45.
- 수업이 `ended`이고 리포트가 `done`이어야 한다.
- 선별: 녹음이 있는 선생님(사용자) 발화를 이어 붙여 목표 길이 ±5초 구간 후보를 만들고(맞힌 질문 직전 설명을 우선), LLM이 가장 설명이 잘 된 후보와 제목을 고른다. LLM이 실패하면 첫 후보를 쓴다.
- 영상에는 과목명, AI 학생, "AI로 자동 생성됨" 문구가 들어간다. 선생님(사용자) 설명은 음성과 아래쪽 자막으로, AI 학생의 질문은 말풍선 안 글씨로 나온다. 말풍선은 그 질문에 답하는 구간 내내 떠 있고, 45자를 넘으면 줄여서 `…`로 끝낸다.

**202**

```json
{
  "shortform": {
    "id": "uuid",
    "lesson_id": "uuid",
    "status": "rendering",
    "ai_generated": true,
    "title": "삼투 현상을 이렇게 이해했어요",
    "duration_sec": 44,
    "created_at": "2026-11-29T05:40:00Z"
  },
  "poll_after_ms": 5000
}
```

| status | code | 상황 |
| --- | --- | --- |
| 400 | `invalid_request` / `invalid_lesson_id` / `validation_error` | 본문 형식 오류, `lesson_id`가 uuid가 아님, `target_duration_sec` 범위 밖 |
| 401 | — | 로그인하지 않음 |
| 404 | `lesson_not_found` | 없는 수업이거나 다른 사용자의 수업 |
| 405 | `method_not_allowed` | POST, GET 외 메서드 |
| 409 | `lesson_not_ended` | 아직 끝나지 않은 수업 |
| 409 | `student_not_selected` | 수업에 `ai_student`가 없음 |
| 409 | `report_not_ready` | 리포트가 `done`이 아님 |
| 409 | `shortform_already_exists` | 이미 숏폼이 있음 (`details.shortform_id`). `failed`면 같은 요청으로 다시 만들 수 있다 |
| 422 | `no_highlight_found` | 녹음된 설명이 15초 미만이거나 음성 파일을 쓸 수 없음 |
| 500 | `server_misconfigured` | `CREATOMATE_API_KEY` / `CREATOMATE_WEBHOOK_SECRET` 미설정 |
| 502 | `render_request_failed` | Creatomate 요청 실패 |

### `GET /shorts?lesson_id=uuid`

본인 수업의 숏폼 진행 상태. 없으면 `{ "shortform": null }`.

```json
{
  "shortform": {
    "id": "uuid", "lesson_id": "uuid", "status": "rendering",
    "title": "…", "duration_sec": 44, "error_code": null, "published_at": null
  }
}
```

`error_code`: `render_failed`(Creatomate 렌더 실패), `store_failed`(영상 저장 실패), `audio_unavailable`, `render_request_failed`.

`rendering`이 1분 넘게 이어지면 이 요청이 Creatomate에 직접 상태를 물어 영상을 저장하고 `ready`/`failed`로 바꾼 결과를 돌려준다(웹훅을 놓친 경우의 복구).

### `creatomate-webhook`

Creatomate가 렌더 성공·실패 때 호출한다. 사용자 JWT가 없어 `verify_jwt = false`이고, 웹훅 주소의 `?token=`(= `CREATOMATE_WEBHOOK_SECRET`)으로 인증한다. 본문은 믿지 않고 렌더 ID로 Creatomate에서 상태를 다시 읽는다. 아직 완료로 안 보이면 3초 간격으로 최대 5번 다시 읽고, 그래도 아니면 `503 render_not_final`(Creatomate 재시도 + `GET /shorts` 복구). 성공하면 `{user_id}/{shortform_id}.mp4`(+ `.jpg` 썸네일)를 `shortforms` 버킷에 복사하고 `status = ready`, `published_at`을 채운다.

### 준비물

- Secrets: `CREATOMATE_API_KEY`, `CREATOMATE_WEBHOOK_SECRET`(임의의 긴 문자열)
- 공개 버킷 `shorts-assets`(마이그레이션 `20261205000000`)에 이미지 업로드: `classroom-bg.png`(칠판·선반·바닥이 합쳐진 9:16 배경 한 장, 1080×1920 권장), `dapdapi-full.png`, `chorongi-full.png`, `ttokttogi-full.png`, `kkanjogi-full.png`
- 영상 레이아웃(위치·글꼴·크기)은 `supabase/functions/shorts/timeline.ts`의 `buildRenderRequest`와 `BUBBLE`(말풍선 글씨 자리)에 있다. 말풍선 그림은 AI 학생 이미지에 들어 있어야 한다.
