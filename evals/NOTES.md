# Eval System Notes

## Phase 0: Rescue, Then Clean (22 Dec 2026)
- Migrated `20` CORE + `15` EXTENDED + `9` JD cases (`44` total) into `evals/data/questions/migrated-baseline.jsonl`.
- Copied all `23` PDFs + `manifest.json` into `evals/data/docs/`.
- Saved pre-migration pass/fail history (`101` traces) into `evals/baseline-history.md`.
- Verified `ext-10` ("60 Nm"), `core-18` (refusal on 2026-only snippet), and Turn 5 (`Table 2-1` Power Flux-Density in `faa-ac-20-199.pdf`).
- Deleted old `~/Documents/rag-testing` logs, scripts, docs, and temp files after migration.

## Phase 1: First Slice (22 Dec 2026)
- Built `evals/src/first-slice.js` and ran `core-07` (good candidate) and `core-10` (weak candidate) against local Postgres (`rag_eval`) and `ollama:qwen3.5:9b-nvfp4`.
- `core-07`: FTS matched 2 chunks (`chunk=15 score=0.0338`, `chunk=14 score=0.0337`), answered `Rule 6(8)` + `sub-rule (7) of Rule 3`, matching Oracle.
- `core-10`: FTS matched 0 chunks (`score=0.0000` for chunks `0..5`), false refusal; Oracle passed (`January 2, 2030`, `EO 14306`, `OMB M-26-15`).
- Rendered terminal captures: `evals/reports/fig1_good_slice.png`, `evals/reports/fig2_weak_slice.png`.
- Key observation: `core-07` only matched FTS (`chunk=15, 14`) because the word `"or"` in the question produced an `|` operator in `websearch_to_tsquery` — proving how the FTS bug hides on lucky phrasing.

## Phase 2: Eval System Design (22 Dec 2026)
- Lighter JSONL-based `evals/` system inside repo: `config/`, `data/`, `src/`, `results/` (gitignored), `reports/`.
- Tracks full run manifest (`runId`, git commit + dirty state, settings hash, dataset hash, grader hash, model, DB/pgvector, seed=42, temp=0, num_ctx=16384) and fails loudly if `prompt_eval_count >= num_ctx`.

## Phase 3: Frozen Question Set (22 Dec 2026)
- Built `evals/data/questions/eval-questions.jsonl` with **60 hand-verified questions** (`42` dev, `18` test) + `4` generated variants (`datasetHash=2e883cd058ceb5da`).
- Froze `evals/src/graders.js` and recorded freeze in `evals/CHANGELOG.md`.
- Verified `npm run eval:setup` (`14/14` PDFs indexed) and `npm run eval:check` (`ALL 5 SANITY CHECKS PASSED`).

## Phase 4–6: Baseline & Experiment Runs (22 Dec 2026)
- `baseline-ret-1797948539084` (64 Qs, retrieval-only): `Recall@6=0.482 [0.357..0.610]`, `MRR=0.266` (`dev=0.487/0.252`, `test=0.471/0.299`).
- `baseline-dev25-1797948539877` (25 dev Qs, local Ollama): `Passed=15/25`, `Recall@6=0.455 [0.269..0.653]`, `MRR=0.235`. Identified 5 lucky passes (`fillerRate=1.0`, `recallAtK=0`).
- `hybrid-ret-1797949254448` (64 Qs, isolated `600/120` Hybrid RRF+Quota): `Recall@6=0.500 [0.373..0.627]`, `MRR=0.442` (`dev=0.487/0.436`, `test=0.529/0.456`).
- Saved `evals/FINDINGS.md` and `evals/reports/baseline-dev25-1797948539877.md`.

## Phase 7: Stability & Screenshots (22 Dec 2026)
- Ran `core-07` and `core-10` 5× each (`stability-core07-core10.json`): `core-07` passed `5/5` (`chunks=15,14,0,1,2,3`); `core-10` failed `5/5` (`false_refusal`, `chunks=0..5`).
- Captured 9 figures (`fig1_eval_check.png`..`fig9_browser_injection.png`) and built `evals/reports/contact_sheet.png`.
