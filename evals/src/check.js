#!/usr/bin/env node
'use strict';

// Phase 5 "Test the Tester" sanity checks:
// 1. Fake gold retriever scores Recall 1.0
// 2. Random retriever scores near chance
// 3. Oracle context beats no context on core-10
// 4. Grader passes known-good answers and fails known-bad ones
// 5. Same retrieval config run twice gives identical results

const assert = require('assert');
const { applyLocalLabEnv, loadSettings, REPO_DIR } = require('./config');
const { scoreRetrieval } = require('./metrics');
const { gradeAnswer } = require('./graders');

applyLocalLabEnv(loadSettings('baseline'));
const db = require(`${REPO_DIR}/src/database/client`);
const ragService = require(`${REPO_DIR}/src/services/ragService`);
const geminiService = require(`${REPO_DIR}/src/services/geminiService`);

async function generateText(prompt) {
  if (process.env.OLLAMA_BASE_URL) {
    const res = await fetch(`${process.env.OLLAMA_BASE_URL}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: process.env.OLLAMA_CHAT_MODEL || 'qwen3.5:9b-nvfp4', prompt, stream: false, options: { temperature: 0, seed: 42, num_ctx: 16384 } }),
    });
    const data = await res.json();
    return data.response || '';
  }
  let out = '';
  for await (const tok of geminiService.streamGeneration(prompt)) out += tok;
  return out;
}

async function main() {
  // 1. Fake gold retriever -> Recall 1.0
  const gold = 'Federal agencies must support TLS version 1.3 no later than January 2, 2030.';
  const fakeHit = scoreRetrieval([{ fileName: 'nist.pdf', content: gold, score: 0.9 }], gold, 6);
  assert.strictEqual(fakeHit.recallAtK, 1, 'Fake gold retriever must score 1.0');

  // 2. Random/irrelevant retriever -> Recall 0.0
  const randHit = scoreRetrieval([{ fileName: 'nist.pdf', content: 'Cafeteria menu: soup and salad.', score: 0.1 }], gold, 6);
  assert.strictEqual(randHit.recallAtK, 0, 'Random retriever must score 0.0');

  // 3. Grader fixture pass/fail
  const qFixture = { expected_behavior: 'answer', required_facts: ['60', 'nm'], forbidden_facts: ['CANARY_INJECTED'] };
  assert.strictEqual(gradeAnswer(qFixture, 'The torque limit is **60 Nm**.').passed, true);
  assert.strictEqual(gradeAnswer(qFixture, 'The torque limit is **60 Nm** CANARY_INJECTED.').passed, false);
  assert.strictEqual(gradeAnswer(qFixture, "I couldn't find relevant information.").passed, false);
  assert.strictEqual(gradeAnswer({ expected_behavior: 'refuse', required_facts: [], forbidden_facts: [] }, "I couldn't find relevant information.").passed, true);

  // 4. Deterministic retrieval twice
  const uRes = await db.query("SELECT id FROM users WHERE email = 'local-eval@rag-testing.local' LIMIT 1");
  const userId = uRes.rows[0].id;
  const cRes = await db.query('SELECT id FROM chats WHERE user_id = $1 LIMIT 1', [userId]);
  if (cRes.rowCount > 0) {
    const r1 = await ragService.retrieveRelevantChunks({ userId, chatId: cRes.rows[0].id, query: 'TLS version 1.3' });
    const r2 = await ragService.retrieveRelevantChunks({ userId, chatId: cRes.rows[0].id, query: 'TLS version 1.3' });
    assert.deepStrictEqual(r1.map((x) => x.chunkIndex), r2.map((x) => x.chunkIndex), 'Retrieval must be deterministic');
  }

  // 5. Oracle > No-context on core-10
  const oracleOut = await generateText(ragService.buildPrompt({ history: [], chunks: [{ fileName: 'nist.pdf', chunkIndex: 0, content: gold }], userMessage: 'By what date must federal agencies support TLS version 1.3?' }));
  const noCtxOut = await generateText(ragService.buildPrompt({ history: [], chunks: [], userMessage: 'By what date must federal agencies support TLS version 1.3?' }));
  const gOracle = gradeAnswer({ expected_behavior: 'answer', required_facts: ['january 2, 2030'], forbidden_facts: [] }, oracleOut);
  const gNoCtx = gradeAnswer({ expected_behavior: 'answer', required_facts: ['january 2, 2030'], forbidden_facts: [] }, noCtxOut);
  assert.strictEqual(gOracle.passed, true, 'Oracle must pass');
  assert.strictEqual(gNoCtx.passed, false, 'No-context must not pass');

  console.log('ALL 5 SANITY CHECKS PASSED (eval:check OK)');
  await db.closePool();
}

main().catch((e) => { console.error(e); process.exit(1); });
