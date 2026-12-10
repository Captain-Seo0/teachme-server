# 요소 판정 측정 하네스

`judgeElements`(요소 단위 판정)를 사람이 매긴 라벨과 비교한다. 샘플마다 3번씩 호출한다.

```
OPENAI_API_KEY=... deno run --allow-env --allow-net --allow-read scripts/eval/run.ts scripts/eval/samples.json
```

- 샘플은 `dialogue`(`[{speaker:"teacher"|"student", text}]`, 시간순 전체 대화) 또는 `utterance`(교사 발화 하나)를 쓴다. AI 점수는 리포트와 같은 식(교사가 다룬 개념의 요소만 기준)이므로 `human_score`도 같은 식으로 매긴다.
- `samples.json` 형식은 `samples.example.json` 참고. 복사해서 `samples.json`으로 만든다.
- 출력: 요소 일치율, 혼동행렬(특히 wrong 의 recall), Cohen's kappa, 사람 점수 vs AI 점수 평균 오차, 3회 일관성, quote 검증으로 강등된 횟수.
- `OPENAI_API_KEY`는 환경변수로만 읽는다. samples 에는 개인정보(이름·학교·연락처 등)를 넣지 않는다.
