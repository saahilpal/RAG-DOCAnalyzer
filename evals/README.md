# RAG-DOCAnalyzer Evaluation System

All runs use local Postgres (`rag-eval-pg` on port `5433`) and local Ollama (`qwen3.5:9b-nvfp4`, `nomic-embed-text`). Never calls Gemini, Firebase, or Supabase.

## 5 Steps to Run
1. **Verify DB, model, and PDFs:** `npm run eval:setup`
2. **Sanity-check the test harness:** `npm run eval:check`
3. **Run baseline evaluation:** `npm run eval:run -- --suite dev --config baseline --tag baseline`
4. **Compare any two runs:** `npm run eval:compare -- <runA> <runB>`
5. **Inspect one question or write a report:** `npm run eval:show -- core-10` or `npm run eval:report -- <runId>`
