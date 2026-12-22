#!/usr/bin/env node
'use strict';

// Runs switchable retrieval & chunking experiments in an isolated eval_lab schema
// (never modifies public.chunks or app defaults) and writes a JSONL run for eval:compare.

const fs = require('fs');
const path = require('path');
const pdfParse = require('pdf-parse');
const {
  DOCS_DIR,
  QUESTIONS_DIR,
  RESULTS_DIR,
  REPO_DIR,
  sha256File,
  applyLocalLabEnv,
  loadSettings,
  buildManifest,
} = require('./config');
const { scoreRetrieval, wilsonCI } = require('./metrics');
const { graderHash } = require('./graders');

const settings = loadSettings('hybrid_rrf_quota');
applyLocalLabEnv(settings);

const db = require(`${REPO_DIR}/src/database/client`);
const { chunkText } = require(`${REPO_DIR}/src/utils/chunkText`);
const geminiService = require(`${REPO_DIR}/src/services/geminiService`);

function l2Norm(vec) {
  const n = Math.sqrt(vec.reduce((s, x) => s + x * x, 0)) || 1;
  return vec.map((x) => x / n);
}

async function main() {
  const datasetPath = path.join(QUESTIONS_DIR, 'eval-questions.jsonl');
  const questions = fs.readFileSync(datasetPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const pdfFiles = [...new Set(questions.flatMap((q) => q.documents))];

  await db.query(`
    CREATE SCHEMA IF NOT EXISTS eval_lab;
    DROP TABLE IF EXISTS eval_lab.chunks CASCADE;
    CREATE TABLE eval_lab.chunks (
      id SERIAL PRIMARY KEY,
      file_name TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      content TEXT NOT NULL,
      embedding vector(768),
      search_vector tsvector GENERATED ALWAYS AS (to_tsvector('english', COALESCE(content, ''))) STORED
    );
    CREATE INDEX idx_evallab_fts ON eval_lab.chunks USING GIN (search_vector);
    CREATE INDEX idx_evallab_hnsw ON eval_lab.chunks USING hnsw (embedding vector_cosine_ops);
  `);

  let totalChunks = 0;
  let oversized = 0;

  for (const file of pdfFiles) {
    const parsed = await pdfParse(fs.readFileSync(path.join(DOCS_DIR, file)));
    const chunks = chunkText(parsed.text || '', settings.chunkTokens, settings.chunkOverlap);
    for (const c of chunks) {
      totalChunks += 1;
      let vecLit = null;
      try {
        const [vec] = await geminiService.embedTexts([c.content], { taskType: 'RETRIEVAL_DOCUMENT' });
        vecLit = `[${l2Norm(vec).map((v) => v.toFixed(6)).join(',')}]`;
      } catch {
        oversized += 1;
        const [vec] = await geminiService.embedTexts([c.content.slice(0, 1800)], { taskType: 'RETRIEVAL_DOCUMENT' });
        vecLit = `[${l2Norm(vec).map((v) => v.toFixed(6)).join(',')}]`;
      }
      await db.query(
        'INSERT INTO eval_lab.chunks (file_name, chunk_index, content, embedding) VALUES ($1, $2, $3, $4::vector)',
        [file, c.chunkIndex, c.content, vecLit],
      );
    }
  }

  const pg = await db.query('SELECT version()');
  const vec = await db.query("SELECT extversion FROM pg_extension WHERE extname = 'vector'");
  const runId = `hybrid-ret-${Date.now()}`;
  const outPath = path.join(RESULTS_DIR, `${runId}.jsonl`);
  const manifest = buildManifest({
    runId,
    tag: 'hybrid-ret',
    configName: 'hybrid_rrf_quota',
    settings,
    datasetPath,
    datasetHash: sha256File(datasetPath),
    graderHash: graderHash(),
    dbInfo: `${pg.rows[0].version.split(',')[0]} / pgvector ${vec.rows[0]?.extversion}`,
  });
  fs.writeFileSync(outPath, `${JSON.stringify(manifest)}\n`);

  let answerable = 0;
  let hits = 0;
  let mrrSum = 0;

  for (const q of questions) {
    const [qEmb] = await geminiService.embedTexts([q.text], { taskType: 'RETRIEVAL_QUERY' });
    const qLit = `[${l2Norm(qEmb).map((v) => v.toFixed(6)).join(',')}]`;
    const t0 = performance.now();

    const vecRows = (await db.query(
      `SELECT file_name, chunk_index, content FROM eval_lab.chunks
       WHERE file_name = ANY($1::text[]) AND embedding IS NOT NULL
       ORDER BY embedding <=> $2::vector LIMIT $3`,
      [q.documents, qLit, settings.candidateSize],
    )).rows;

    const ftsRows = (await db.query(
      `SELECT file_name, chunk_index, content FROM eval_lab.chunks
       WHERE file_name = ANY($1::text[]) AND search_vector @@ websearch_to_tsquery('english', $2)
       ORDER BY ts_rank_cd(search_vector, websearch_to_tsquery('english', $2)) DESC LIMIT $3`,
      [q.documents, q.text, settings.candidateSize],
    )).rows;

    const byKey = new Map();
    const add = (rows) => rows.forEach((r, idx) => {
      const k = `${r.file_name}:${r.chunk_index}`;
      const cur = byKey.get(k) || { fileName: r.file_name, chunkIndex: r.chunk_index, content: r.content, score: 0 };
      cur.score += 1 / (60 + idx + 1);
      byKey.set(k, cur);
    });
    add(vecRows);
    add(ftsRows);
    const ranked = [...byKey.values()].sort((a, b) => b.score - a.score);
    const picked = [];
    const counts = {};
    for (const c of ranked) {
      if ((counts[c.fileName] || 0) < settings.perDocQuota) {
        picked.push(c);
        counts[c.fileName] = (counts[c.fileName] || 0) + 1;
      }
      if (picked.length >= settings.topK) break;
    }

    const retrievalMs = Math.round(performance.now() - t0);
    const retrieval = scoreRetrieval(picked, q.gold_text, settings.topK);
    if (q.expected_behavior === 'answer') {
      answerable += 1;
      hits += retrieval.recallAtK;
      mrrSum += retrieval.mrr;
    }

    fs.appendFileSync(outPath, `${JSON.stringify({
      recordType: 'result',
      id: q.id,
      type: q.type,
      text: q.text,
      expectedBehavior: q.expected_behavior,
      parsedQuery: 'hybrid(vector <=>, fts @@, RRF k=60, quota=2)',
      chunks: picked.map((c) => ({ fileName: c.fileName, chunkIndex: c.chunkIndex, score: Number(c.score.toFixed(4)), snippet: c.content.replace(/\s+/g, ' ').slice(0, 120) })),
      retrieval,
      answer: '',
      passed: false,
      refused: false,
      reason: 'retrieval_only',
      promptTokens: 0,
      latencyMs: { retrieval: retrievalMs, ttft: 0, total: retrievalMs },
    })}\n`);
  }

  const recall = Number((hits / answerable).toFixed(3));
  const ci = wilsonCI(hits, answerable);
  console.log(`Hybrid RRF+Quota (600/120): chunks=${totalChunks}, oversized=${oversized}, Recall@6=${recall} [${ci.low}..${ci.high}], MRR=${(mrrSum / answerable).toFixed(3)}`);
  console.log(`Saved: ${outPath}`);
  await db.closePool();
}

main().catch((e) => { console.error(e); process.exit(1); });
