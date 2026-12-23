#!/usr/bin/env node
'use strict';

// Prints one question's trace from a run JSONL (or latest run): question,
// parsed query, retrieved chunks with scores, answer, and oracle result.

const fs = require('fs');
const path = require('path');
const { RESULTS_DIR } = require('./config');

function findLatestRun() {
  if (!fs.existsSync(RESULTS_DIR)) return null;
  const files = fs.readdirSync(RESULTS_DIR).filter((f) => f.endsWith('.jsonl')).sort();
  return files.length ? path.join(RESULTS_DIR, files[files.length - 1]) : null;
}

function main() {
  const [qid, runArg] = process.argv.slice(2);
  if (!qid) {
    console.error('Usage: npm run eval:show -- <question-id> [runId]');
    process.exit(1);
  }
  const file = runArg ? path.join(RESULTS_DIR, `${runArg}.jsonl`) : findLatestRun();
  if (!file || !fs.existsSync(file)) {
    console.error('No run file found in evals/results/. Run eval:run first.');
    process.exit(1);
  }
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const r = rows.find((x) => x.recordType === 'result' && x.id === qid);
  if (!r) {
    console.error(`Question ${qid} not found in ${path.basename(file)}`);
    process.exit(1);
  }
  console.log(`=== ${r.id} (${r.type} | passed=${r.passed} | reason=${r.reason}) ===`);
  console.log(`Question:     ${r.text}`);
  console.log(`Parsed query: ${r.parsedQuery || 'N/A'}`);
  console.log(`Gold rank:    ${r.retrieval.goldRank ?? 'missed'} | Filler rate: ${r.retrieval.fillerRate}`);
  console.log('Chunks:');
  (r.chunks || []).forEach((c, i) => console.log(`  [${i + 1}] ${c.fileName}#${c.chunkIndex} score=${c.score} | "${c.snippet}..."`));
  console.log(`\nAnswer:\n${r.answer || '(retrieval-only run)'}`);
  if (r.oracleAnswer) console.log(`\nOracle:\n${r.oracleAnswer}`);
}

main();
