#!/usr/bin/env node
'use strict';

// Runs core-07 and core-10 five times each to verify retrieval and generation stability.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { QUESTIONS_DIR, DOCS_DIR, RESULTS_DIR, REPO_DIR, applyLocalLabEnv, loadSettings } = require('./config');
const { gradeAnswer } = require('./graders');

applyLocalLabEnv(loadSettings('baseline'));
const db = require(`${REPO_DIR}/src/database/client`);
const ragService = require(`${REPO_DIR}/src/services/ragService`);
const geminiService = require(`${REPO_DIR}/src/services/geminiService`);

async function main() {
  const qs = fs.readFileSync(path.join(QUESTIONS_DIR, 'eval-questions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const targets = ['core-07', 'core-10'].map((id) => qs.find((q) => q.id === id));
  const userId = (await db.query("SELECT id FROM users WHERE email = 'local-eval@rag-testing.local' LIMIT 1")).rows[0].id;

  const summary = {};
  for (const q of targets) {
    const chat = (await db.query('INSERT INTO chats (user_id, title) VALUES ($1, $2) RETURNING id', [userId, `stab-${q.id}`])).rows[0];
    for (const f of q.documents) {
      const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(DOCS_DIR, f))).digest('hex');
      const d = await db.query('SELECT id FROM documents WHERE user_id = $1 AND document_hash = $2 LIMIT 1', [userId, hash]);
      await db.query('INSERT INTO chat_documents (chat_id, document_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [chat.id, d.rows[0].id]);
    }
    const runs = [];
    for (let i = 1; i <= 5; i += 1) {
      const chunks = await ragService.retrieveRelevantChunks({ userId, chatId: chat.id, query: q.text });
      let ans = '';
      for await (const tok of geminiService.streamGeneration(ragService.buildPrompt({ history: [], chunks, userMessage: q.text }))) ans += tok;
      const g = gradeAnswer(q, ans.trim());
      runs.push({ run: i, chunks: chunks.map((c) => c.chunkIndex), passed: g.passed, reason: g.reason, answer: ans.trim() });
      console.log(`[${q.id} run ${i}/5] passed=${g.passed} reason=${g.reason} chunks=${chunks.map((c) => c.chunkIndex).join(',')}`);
    }
    summary[q.id] = runs;
  }
  fs.writeFileSync(path.join(RESULTS_DIR, 'stability-core07-core10.json'), JSON.stringify(summary, null, 2));
  await db.closePool();
}

main().catch((e) => { console.error(e); process.exit(1); });
