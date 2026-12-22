#!/usr/bin/env node
'use strict';

// Phase 1 First Slice: runs a single question (or small slice) through the real
// retrieval + prompt pipeline and prints the parsed tsquery, retrieved chunks with
// FTS scores, the local model's answer, and an Oracle answer (gold text only).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

process.env.NODE_ENV = 'development';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:5433/rag_eval';
process.env.SUPABASE_URL = 'http://127.0.0.1:5433';
process.env.SUPABASE_SERVICE_KEY = 'local-eval-dummy';
process.env.GEMINI_API_KEY = 'local-eval-dummy';
process.env.JWT_SECRET = 'local-eval-secret-key-at-least-32-chars';
process.env.CORS_ORIGIN = 'http://localhost:3000';
process.env.RETRIEVAL_MODE = 'fts';
process.env.LLM_PROVIDER = 'ollama';
process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
process.env.OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'qwen3.5:9b-nvfp4';
process.env.OLLAMA_NUM_CTX = '16384';
process.env.OLLAMA_SEED = '42';
process.env.RAG_TOP_K = '6';
process.env.AI_TIMEOUT_MS = '120000';
process.env.ENABLE_DOCUMENT_WORKER = 'false';

const REPO = path.join(__dirname, '..', '..');
const db = require(`${REPO}/src/database/client`);
const ragService = require(`${REPO}/src/services/ragService`);
const geminiService = require(`${REPO}/src/services/geminiService`);

const DOCS_DIR = path.join(__dirname, '..', 'data', 'docs');
const Q_PATH = path.join(__dirname, '..', 'data', 'questions', 'migrated-baseline.jsonl');

async function generate(prompt) {
  let out = '';
  for await (const tok of geminiService.streamGeneration(prompt)) out += tok;
  return out.trim();
}

async function inspectQuestion(userId, item) {
  const chat = (await db.query('INSERT INTO chats (user_id, title) VALUES ($1, $2) RETURNING id', [userId, `slice-${item.id}`])).rows[0];
  for (const f of item.documents) {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(DOCS_DIR, f))).digest('hex');
    const d = await db.query('SELECT id FROM documents WHERE user_id = $1 AND document_hash = $2 LIMIT 1', [userId, hash]);
    if (d.rowCount > 0) {
      await db.query('INSERT INTO chat_documents (chat_id, document_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [chat.id, d.rows[0].id]);
    }
  }

  // Query parsed tsquery & scores directly to mirror ragService.retrieveFtsChunks
  const tsRes = await db.query("SELECT websearch_to_tsquery('english', $1)::text AS tsq", [item.text]);
  const ftsRes = await db.query(
    `SELECT d.file_name, c.chunk_index, c.content,
            ts_rank_cd(c.search_vector, websearch_to_tsquery('english', $3)) AS score
     FROM chunks c
     JOIN documents d ON d.id = c.document_id
     JOIN chat_documents cd ON cd.document_id = d.id
     JOIN chats ch ON ch.id = cd.chat_id
     WHERE ch.user_id = $1 AND ch.id = $2 AND d.status = 'indexed'
     ORDER BY score DESC, c.chunk_index ASC
     LIMIT 6`,
    [userId, chat.id, item.text],
  );

  const chunks = await ragService.retrieveRelevantChunks({ userId, chatId: chat.id, query: item.text });
  const answer = await generate(ragService.buildPrompt({ history: [], chunks, userMessage: item.text }));
  const oracle = item.gold_text
    ? await generate(ragService.buildPrompt({ history: [], chunks: [{ fileName: item.documents[0], chunkIndex: 0, content: item.gold_text }], userMessage: item.text }))
    : null;

  console.log(`=== ${item.id} (${item.type} | ${item.documents.join(', ')}) [LOCAL TEST] ===`);
  console.log(`Question:       ${item.text}`);
  console.log(`Parsed tsquery: ${tsRes.rows[0].tsq}`);
  console.log('Retrieved (top 6):');
  ftsRes.rows.forEach((r, i) => {
    const snip = String(r.content || '').replace(/\s+/g, ' ').slice(0, 95);
    console.log(`  [${i + 1}] chunk=${r.chunk_index} score=${Number(r.score).toFixed(4)} | "${snip}..."`);
  });
  console.log(`\nApp Answer:\n${answer}`);
  if (oracle) console.log(`\nOracle Answer (gold text only):\n${oracle}`);
  console.log('');
}

async function main() {
  const targetIds = process.argv.slice(2);
  const ids = targetIds.length > 0 ? targetIds : ['core-07', 'core-10'];
  const uRes = await db.query("SELECT id FROM users WHERE email = 'local-eval@rag-testing.local' LIMIT 1");
  const userId = uRes.rows[0].id;
  const all = fs.readFileSync(Q_PATH, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  for (const id of ids) {
    const item = all.find((q) => q.id === id);
    if (item) await inspectQuestion(userId, item);
  }
  await db.closePool();
}

main().catch((e) => { console.error(e); process.exit(1); });
