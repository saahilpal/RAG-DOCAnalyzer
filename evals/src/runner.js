#!/usr/bin/env node
'use strict';

// Runs the eval suite against a named config in evals/config/settings.json.
// Writes a self-describing manifest + per-question JSONL to evals/results/.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  QUESTIONS_DIR,
  DOCS_DIR,
  RESULTS_DIR,
  THRESHOLDS_PATH,
  REPO_DIR,
  sha256File,
  applyLocalLabEnv,
  loadSettings,
  buildManifest,
} = require('./config');
const { scoreRetrieval, wilsonCI } = require('./metrics');
const { gradeAnswer, graderHash } = require('./graders');

function parseArgs(argv) {
  const out = { suite: 'dev', config: 'baseline', tag: 'baseline', retrievalOnly: false, limit: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--suite') out.suite = argv[++i];
    else if (argv[i] === '--config') out.config = argv[++i];
    else if (argv[i] === '--tag') out.tag = argv[++i];
    else if (argv[i] === '--retrieval-only') out.retrievalOnly = true;
    else if (argv[i] === '--limit') out.limit = Number(argv[++i]) || 0;
  }
  return out;
}

function l2Normalize(vec) {
  const norm = Math.sqrt(vec.reduce((s, x) => s + x * x, 0)) || 1;
  return vec.map((x) => x / norm);
}

async function retrieveWithSettings(db, ragService, geminiService, { userId, chatId, query, settings }) {
  const tsRes = await db.query("SELECT websearch_to_tsquery('english', $1)::text AS tsq", [query]);
  const parsedQuery = tsRes.rows[0]?.tsq || '';

  if (settings.retrievalMode === 'fts') {
    const whereMatch = settings.ftsRequireMatch ? "AND c.search_vector @@ websearch_to_tsquery('english', $3)" : '';
    const res = await db.query(
      `SELECT d.id AS document_id, d.file_name, c.chunk_index, c.content,
              ts_rank_cd(c.search_vector, websearch_to_tsquery('english', $3)) AS score
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
       JOIN chat_documents cd ON cd.document_id = d.id
       JOIN chats ch ON ch.id = cd.chat_id
       WHERE ch.user_id = $1 AND ch.id = $2 AND d.status = 'indexed' ${whereMatch}
       ORDER BY score DESC, c.chunk_index ASC
       LIMIT $4`,
      [userId, chatId, query, settings.topK],
    );
    return { parsedQuery, chunks: res.rows.map((r) => ({ documentId: r.document_id, fileName: r.file_name, chunkIndex: r.chunk_index, content: r.content, score: Number(r.score) })) };
  }

  // Vector or Hybrid RRF using <=> cosine operator
  const [emb] = await geminiService.embedTexts([query], { taskType: 'RETRIEVAL_QUERY' });
  const vecLit = `[${l2Normalize(emb).map((v) => v.toFixed(6)).join(',')}]`;
  const vecRes = await db.query(
    `SELECT d.id AS document_id, d.file_name, c.chunk_index, c.page_start, c.page_end, c.content,
            (1 - (c.embedding <=> $3::vector)) AS score
     FROM chunks c
     JOIN documents d ON d.id = c.document_id
     JOIN chat_documents cd ON cd.document_id = d.id
     JOIN chats ch ON ch.id = cd.chat_id
     WHERE ch.user_id = $1 AND ch.id = $2 AND d.status = 'indexed' AND c.embedding IS NOT NULL
     ORDER BY c.embedding <=> $3::vector
     LIMIT $4`,
    [userId, chatId, vecLit, settings.candidateSize],
  );

  if (settings.retrievalMode === 'vector') {
    return { parsedQuery, chunks: vecRes.rows.slice(0, settings.topK).map((r) => ({ documentId: r.document_id, fileName: r.file_name, chunkIndex: r.chunk_index, pageStart: r.page_start, pageEnd: r.page_end, content: r.content, score: Number(r.score) })) };
  }

  // Hybrid RRF (k=60) + optional perDocQuota
  const ftsRes = await db.query(
    `SELECT d.id AS document_id, d.file_name, c.chunk_index, c.page_start, c.page_end, c.content
     FROM chunks c
     JOIN documents d ON d.id = c.document_id
     JOIN chat_documents cd ON cd.document_id = d.id
     JOIN chats ch ON ch.id = cd.chat_id
     WHERE ch.user_id = $1 AND ch.id = $2 AND d.status = 'indexed' AND c.search_vector @@ websearch_to_tsquery('english', $3)
     ORDER BY ts_rank_cd(c.search_vector, websearch_to_tsquery('english', $3)) DESC
     LIMIT $4`,
    [userId, chatId, query, settings.candidateSize],
  );

  const byKey = new Map();
  const addRank = (rows, weight = 1) => {
    rows.forEach((r, idx) => {
      const k = `${r.document_id}:${r.chunk_index}`;
      const cur = byKey.get(k) || { documentId: r.document_id, fileName: r.file_name, chunkIndex: r.chunk_index, pageStart: r.page_start, pageEnd: r.page_end, content: r.content, score: 0 };
      cur.score += weight / (60 + idx + 1);
      byKey.set(k, cur);
    });
  };
  addRank(vecRes.rows);
  addRank(ftsRes.rows);
  const ranked = [...byKey.values()].sort((a, b) => b.score - a.score);

  if (!settings.perDocQuota) return { parsedQuery, chunks: ranked.slice(0, settings.topK) };
  const picked = [];
  const counts = {};
  for (const c of ranked) {
    if ((counts[c.documentId] || 0) < settings.perDocQuota) {
      picked.push(c);
      counts[c.documentId] = (counts[c.documentId] || 0) + 1;
    }
    if (picked.length >= settings.topK) break;
  }
  return { parsedQuery, chunks: picked };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const settings = loadSettings(args.config);
  applyLocalLabEnv(settings);

  const db = require(`${REPO_DIR}/src/database/client`);
  const ragService = require(`${REPO_DIR}/src/services/ragService`);
  const geminiService = require(`${REPO_DIR}/src/services/geminiService`);

  const qFiles = fs.readdirSync(QUESTIONS_DIR).filter((f) => f.endsWith('.jsonl')).sort();
  const datasetPath = path.join(QUESTIONS_DIR, qFiles.includes('eval-questions.jsonl') ? 'eval-questions.jsonl' : qFiles[0]);
  let questions = fs.readFileSync(datasetPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  if (args.suite !== 'all') questions = questions.filter((q) => q.split === args.suite);
  if (args.limit > 0) questions = questions.slice(0, args.limit);

  const pg = await db.query('SELECT version()');
  const vec = await db.query("SELECT extversion FROM pg_extension WHERE extname = 'vector'");
  const runId = `${args.tag}-${Date.now()}`;
  const manifest = buildManifest({
    runId,
    tag: args.tag,
    configName: args.config,
    settings,
    datasetPath,
    datasetHash: sha256File(datasetPath),
    graderHash: graderHash(),
    dbInfo: `${pg.rows[0].version.split(',')[0]} / pgvector ${vec.rows[0]?.extversion}`,
  });

  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const outPath = path.join(RESULTS_DIR, `${runId}.jsonl`);
  fs.writeFileSync(outPath, `${JSON.stringify(manifest)}\n`);

  const userId = (await db.query("SELECT id FROM users WHERE email = 'local-eval@rag-testing.local' LIMIT 1")).rows[0].id;
  let passedCount = 0;
  let answerable = 0;
  let recallHits = 0;
  let mrrSum = 0;

  for (const q of questions) {
    const chat = (await db.query('INSERT INTO chats (user_id, title) VALUES ($1, $2) RETURNING id', [userId, `${runId}-${q.id}`])).rows[0];
    for (const f of q.documents) {
      const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(DOCS_DIR, f))).digest('hex');
      const d = await db.query('SELECT id FROM documents WHERE user_id = $1 AND document_hash = $2 LIMIT 1', [userId, hash]);
      if (d.rowCount > 0) await db.query('INSERT INTO chat_documents (chat_id, document_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [chat.id, d.rows[0].id]);
    }

    const t0 = performance.now();
    const searchQ = (!args.retrievalOnly && q.earlier_turns && q.earlier_turns.length > 0)
      ? await ragService.rewriteFollowUpQuery({ history: q.earlier_turns, userMessage: q.text })
      : q.text;
    const { parsedQuery, chunks } = await retrieveWithSettings(db, ragService, geminiService, { userId, chatId: chat.id, query: searchQ, settings });
    const retrievalMs = Math.round(performance.now() - t0);
    const retrieval = scoreRetrieval(chunks, q.gold_text, settings.topK);

    let answer = '';
    let grade = { passed: false, refused: false, reason: 'retrieval_only', factRatio: 0 };
    let promptTokens = 0;
    let ttftMs = 0;
    let totalMs = retrievalMs;

    if (!args.retrievalOnly) {
      const prompt = ragService.buildPrompt({ history: q.earlier_turns || [], chunks, userMessage: q.text });
      let meta = {};
      const g0 = performance.now();
      for await (const tok of geminiService.streamGeneration(prompt, { onMetadata: (m) => { meta = m; } })) {
        if (!ttftMs) ttftMs = Math.round(performance.now() - g0);
        answer += tok;
      }
      totalMs = Math.round(performance.now() - t0);
      promptTokens = meta.prompt_eval_count || 0;
      if (promptTokens >= 16384) throw new Error(`PROMPT_TRUNCATED on ${q.id}: ${promptTokens} >= 16384`);
      answer = geminiService.sanitizeModelOutput(answer);
      answer = ragService.validateCitations(answer, chunks.length).answer;
      grade = gradeAnswer(q, answer);
    }

    if (grade.passed) passedCount += 1;
    if (q.expected_behavior === 'answer') {
      answerable += 1;
      recallHits += retrieval.recallAtK;
      mrrSum += retrieval.mrr;
    }

    const record = {
      recordType: 'result',
      id: q.id,
      type: q.type,
      text: q.text,
      expectedBehavior: q.expected_behavior,
      parsedQuery,
      chunks: chunks.map((c) => ({ fileName: c.fileName, chunkIndex: c.chunkIndex, score: Number(c.score.toFixed(4)), snippet: c.content.replace(/\s+/g, ' ').slice(0, 120) })),
      retrieval,
      answer: answer.trim(),
      ...grade,
      promptTokens,
      latencyMs: { retrieval: retrievalMs, ttft: ttftMs, total: totalMs },
    };
    fs.appendFileSync(outPath, `${JSON.stringify(record)}\n`);
  }

  const recall = answerable ? Number((recallHits / answerable).toFixed(3)) : 0;
  const ci = wilsonCI(recallHits, answerable);
  console.log(`Run ${runId} complete (${questions.length} Qs): Passed=${passedCount}/${questions.length}, Recall@${settings.topK}=${recall} [${ci.low}..${ci.high}], MRR=${answerable ? (mrrSum / answerable).toFixed(3) : 0}`);
  console.log(`Saved: ${outPath}`);

  const thresholds = JSON.parse(fs.readFileSync(THRESHOLDS_PATH, 'utf8'));
  if (!args.retrievalOnly && answerable >= 10 && recall < thresholds.minRecallAt6) {
    console.error(`GATE FAILED: Recall@${settings.topK} (${recall}) < minRecallAt6 (${thresholds.minRecallAt6})`);
    await db.closePool();
    process.exit(1);
  }
  await db.closePool();
}

main().catch((e) => { console.error(e); process.exit(1); });
