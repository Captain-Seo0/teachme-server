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
| `sessions` | 미구현 (501) |
| `shorts` | 미구현 (501) |
| `creatomate-webhook` | 미구현 (501) |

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
- `200` + `started: false`: 처리할 자료가 없다(이미 `processing`/`done`).
- 진행 상황은 앱이 `lesson_materials.processing_status`를 직접 조회한다(RLS). 완료 `done`, 실패 `failed`(+`processing_error`).

### 처리 순서

1. Storage `lesson-materials`에서 파일을 읽는다.
2. PDF는 텍스트 레이어를 읽는다. 글자가 200자 미만이면(스캔본) 또는 이미지면 비전 모델로 OCR한다. OCR은 파일당 20MB까지.
3. `note`에 쪽 범위가 있으면("105P ~ 118P", "3~5쪽", "p.10-20") 그 쪽만 남긴다. 범위에 맞는 쪽이 없으면 전체를 쓴다.
4. 쪽을 넘지 않게 약 800자 단위로 나누고(자료당 최대 300개) 임베딩(`text-embedding-3-small`, 1536차원)과 함께 `material_chunks`에 저장한다. 재시도 시 기존 조각은 지운다.
5. 수업의 모든 조각에서 핵심 개념(최대 12개)을 뽑아 `material_concepts`를 다시 만든다.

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
| `Scanned files over 20MB cannot be read. Upload a text PDF` | 텍스트 레이어 없는 20MB 초과 파일 |
| `No readable text in this file` | 글자를 하나도 못 뽑음 |
| `AI is unavailable` | OpenAI 오류·시간 초과 |
| `Processing failed` | 그 밖의 오류 |
