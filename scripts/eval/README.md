# 요소 판정 측정 하네스

`judgeElements`(요소 단위 판정)를 사람이 매긴 라벨과 비교한다. 샘플마다 3번씩 호출한다.

```
OPENAI_API_KEY=... deno run --allow-env --allow-net --allow-read scripts/eval/run.ts scripts/eval/samples.json
```

- `samples.json` 형식은 `samples.example.json` 참고. 복사해서 `samples.json`으로 만든다.
- 출력: 요소 일치율, 혼동행렬(특히 wrong 의 recall), Cohen's kappa, 사람 점수 vs AI 점수 평균 오차, 3회 일관성, quote 검증으로 강등된 횟수.
- `OPENAI_API_KEY`는 환경변수로만 읽는다. samples 에는 개인정보(이름·학교·연락처 등)를 넣지 않는다.
