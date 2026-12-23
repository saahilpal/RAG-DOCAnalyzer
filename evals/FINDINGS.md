# Eval Findings (`evals/FINDINGS.md`)

All results below ran in the isolated **local lab** (`ollama:qwen3.5:9b-nvfp4`, `nomic-embed-text` 768d, local `PostgreSQL 16.16` + `pgvector 1.0.0`) — not Gemini or production.

## 1. Five Most Important Results
1. **Default FTS fails on multi-word questions (`Reproduced`):** Across `64` questions (`baseline-ret-1797948539084`), `Recall@6` was `0.482 [0.357..0.610]` (`dev=0.487`, `test=0.471`) and `MRR` was `0.266`. Because `ragService.js:90-100` omits `WHERE search_vector @@ ...`, zero-match queries still returned chunks `0..5` with `score=0`. On `baseline-dev25-1797948539877` (`15/25` passed), **5** passing answers (`core-02`, `core-05`, `core-08`, `core-09`, `ext-08`) were **"lucky passes"** (`fillerRate=1.0`, `recallAtK=0`).
2. **Switchable Hybrid RRF + `<=>` + `600/120` + Per-Doc Quota lifts MRR by +66% (`Reproduced`):** In `hybrid-ret-1797949254448` (isolated `eval_lab.chunks`, `230` chunks, `9` oversized), `MRR` jumped from `0.266` to **`0.442`** (`dev=0.436`, `test=0.456`).
3. **Wrong vector operator `<->` skips the HNSW index (`Reproduced`):** `database/schema.sql:118` indexes `vector_cosine_ops` (`<=>`), while `ragService.js:141` queries `<->` (L2), forcing `Seq Scan` (`81.08 ms` at 50k rows vs. `1.14 ms` p95 with `<=>`, from `scale-concurrency-lifecycle` / `baseline-history.md`).
4. **Missing page numbers, `[Source N]` citations, and OCR (`Reproduced`):** `jd-a1` (`partial, partial, partial`) failed page references; `jd-a8` (`0/101` baseline traces) lacked `[Source N]`; scanned PDFs failed with `No readable text found in PDF.`; Hindi text in `hindi-english-govt.pdf` extracted garbled.
5. **Security & Ingestion Bugs (`Reproduced`):** Unverified Firebase email (`200`), 2-step prompt injection (`CANARY_INJECTED`), markdown image exfil (`![tracker](...)`), and 3×15-min retry loop on encrypted/corrupt PDFs all reproduced. (`MAX_PAGES_PER_DOC=40` is a **product limit**, separate from bugs.)

## 2. Where the Pipeline Breaks First (Failure Taxonomy)
| First Stage Broken | Examples / Evidence |
|---|---|
| **Parse** | Scanned PDFs (`No readable text`), garbled Hindi (`hindi-english-govt.pdf`), encrypted/corrupt retry loop, no page numbers |
| **Chunk** | `1000`-word whitespace split overflows `nomic-embed-text` (`20.3%` at `1000/200` vs `9/230` at `600/120`) |
| **Retrieve** | `websearch_to_tsquery` ANDs all words + missing `WHERE @@` (`core-10`, `core-11`, `core-19`, `core-20`, `jd-a3`) |
| **Rank** | `<->` skips HNSW; no per-doc quota (`large-q3` `6/6` DGCA); no reranker (plan only) |
| **Prompt** | No `<document_context>` delimiters (injection succeeds); no `[Source N]` instruction (`0/101` cited) |
| **UI / Auth** | `chat-bubble.tsx` renders external markdown images; `authController.js` skips `email_verified === true`; 1-doc UI cap |
