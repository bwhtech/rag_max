# Evals

The evals ask questions through the same interface that the HTTP server gives its callers, in-process, with the measured profile. An eval runs on a database of its own, so benchmark documents stay out of a live server.

## The rule

`ask` uses one fixed profile (`packages/core/src/profile.ts`). Its settings, the chunker version and every prompt give one hash, which is on every answer and is pinned in `packages/core/src/manifest.test.ts`.

- Change a prompt or a setting only together with a new measurement.
- Write the new hash in the test in the same change, with the measured result in the commit message.
- An option that departs from the profile for one ask (`bestEffort`, `answerModel`) is recorded on that answer as a departure. The hash does not change.

## What was measured, and what was not

The pipeline was developed in the `rag-playground` repository and measured there:

| Set | Result | Where |
|---|---|---|
| MADQA test, 500 hidden questions over 800 PDFs | 93.4% accuracy, 85.0 page F1, rank 9 on 30 November 2026 | the MADQA leaderboard |
| MADQA check set `fresh2`, 245 questions | 95.6% accuracy, 84.7 page F1 | playground |
| MADQA check set `fresh2`, 246 questions | 94.4% accuracy, 83.5 page F1, profile hash `f28ab9ba45767653`, 1 December 2026 | **this repository** |
| Three synthetic manuals, 583 questions | 581 correct, 2 partial, none wrong | playground |

This repository has the same prompts, character for character, and the same search, packing, answer and planner code, moved into modules. Three things differ from the measured run, and the first measurement here had to show that they change nothing beyond the noise between two runs (1 to 2 points):

1. **Key pages and the verify step are live steps of an answer.** In the measured run they were passes over saved answers. The verify step used the key pages as its input then, as it does now.
2. **A corrected answer has its claims rebuilt.** When the verify step reads another value, its answer replaces the first one, as in the measured run. Here the claims are replaced too: one claim that cites the checked pages as image evidence. The answer text that a scorer reads is the same.
3. **The short-answer step is not in this repository.** MADQA scores short answers. That step lives in the scorer, as it did.

The test file of 30 November was built from saved answers, a rerun of 10 questions and a majority vote of the short-answer step. A new run cannot give the same file. The measure of no drift is the check set `fresh2`: a new run here against the playground's 95.6% and 84.7.

### The no-drift measurement, 1 December 2026

All 246 questions of `fresh2`, `FORCE=1`, no errors, $15.90 (about $0.065 a question), and $0.72 for the scorer. The answer with checked citations came after 8.7 s (median), the end of a run after 16.2 s.

| | Playground | This repository |
|---|---|---|
| Accuracy (the scorer's adjusted score) | 95.6% | 94.4% |
| Page F1 | 84.7 | 83.5 |

The two runs differ on 8 of 245 questions, and one more question failed in the scorer. Each of these 9 was scored three more times for both runs:

- 5 are noise in the scorer's judge. The short answers are the same in both runs, and the judge changes its verdict between scorings. The playground's first scoring was lucky on 3 of them.
- 2 come from the wording of the answer model: the same facts, but the short-answer step reads them differently (train/364 and train/1279).
- 1 is a best-effort answer that the answer model marked "not found" (train/1124), with almost the same text as the playground's. With train/1099 (wrong in both runs), 2 of 246 answers stayed "not found". The playground's test run had 4 of 500, so the rate is the same.
- The two "not found" answers cite no page. They give 0.8 of the 1.2 points of page F1. Of the other 31 questions with a different page F1, 15 are better here and 16 are worse.

No difference comes from the code. The result is within the noise between two runs.

## Run an eval

1. Make a database for it and write its settings in `evals/.env.<name>` (not committed): `RAG_DATABASE_URL`, `RAG_DATA_DIR`, `OPENROUTER_API_KEY_FILE`, `RAG_DAILY_CAP_USD`, `RAG_RUN_CONCURRENCY`.
2. Fill a knowledge base.
   - From PDFs: start a server on that database and add them (`POST /v1/knowledge-bases/:kb/sources`). This reads and embeds them, and costs money.
   - From a playground database: `evals/import-playground.sh <knowledge base> <names file>` copies the pages, the passages with their embeddings and ids, and links the files. It reads and embeds nothing, and search finds exactly what it found in the playground. It also needs `PLAYGROUND_DATABASE_URL` and `PLAYGROUND_DATA_DIR`.
3. Ask the questions:

   ```sh
   bun --env-file=evals/.env.madqa evals/run.ts madqa <questions.jsonl> evals/out/<name>.json
   ```

   - `FORCE=1` turns on `bestEffort`, as the MADQA runs had it.
   - `LIMIT=30` asks the first 30 questions: do this first, to see the cost of a question.
   - `RESUME=<partial file>` goes on from a run that stopped.

4. Score the saved file with the benchmark's scorer. The saved fields have the names of the playground's eval files (`id`, `answer`, `abstain`, `cited`, `retrieved`), so its scorers read them unchanged.

Benchmark questions and documents are not in this repository (`evals/madqa/`, `evals/financebench/` and `evals/out/` are ignored): MADQA and FinanceBench are CC BY-NC.

## Costs

An answer with the full profile cost about $0.044 in the playground's test run, plus about $0.008 for the verify step. A run of the 245 questions of `fresh2` is about $13 to $17. State the cost before a run, and keep `RAG_DAILY_CAP_USD` in the eval's settings a little above it.
