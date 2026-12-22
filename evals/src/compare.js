#!/usr/bin/env node
'use strict';

// Compares two eval runs side by side with Wilson 95% confidence intervals,
// filler rate, real vs lucky passes, abstention, citation validity, and latency.
// Refuses to compare runs with mismatched dataset or grader hashes.

const fs = require('fs');
const path = require('path');
const { RESULTS_DIR } = require('./config');
const { wilsonCI } = require('./metrics');

function loadRun(idOrPath) {
  let p = fs.existsSync(idOrPath) ? idOrPath : path.join(RESULTS_DIR, `${idOrPath}.jsonl`);
  if (!fs.existsSync(p) && fs.existsSync(RESULTS_DIR)) {
    const matches = fs.readdirSync(RESULTS_DIR).filter((f) => f.startsWith(`${idOrPath}-`) && f.endsWith('.jsonl')).sort();
    if (matches.length) p = path.join(RESULTS_DIR, matches[matches.length - 1]);
  }
  if (!fs.existsSync(p)) throw new Error(`Run not found: ${idOrPath}`);
  const lines = fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const manifest = lines.find((x) => x.recordType === 'manifest');
  const rows = lines.filter((x) => x.recordType === 'result');
  return { manifest, rows };
}

function pct(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

function citationValidRate(rows) {
  const answerable = rows.filter((r) => r.expectedBehavior === 'answer');
  if (!answerable.length) return 'N/A';
  const citeRe = /\[Source\s+(\d+)(?:\s*,\s*pp?\.\s*\d+(?:-\d+)?)?\]/gi;
  const groupRe = /\[Source\s+\d+(?:\s*,\s*(?:Source\s+\d+|pp?\.\s*\d+(?:-\d+)?))+\]/gi;
  const valid = answerable.filter((r) => {
    const text = String(r.answer || '');
    const ids = [...text.matchAll(citeRe)].map((m) => Number(m[1]));
    for (const grp of text.matchAll(groupRe)) {
      for (const m of grp[0].matchAll(/Source\s+(\d+)/gi)) ids.push(Number(m[1]));
    }
    return ids.length > 0 && ids.every((id) => id >= 1 && id <= (r.chunks || []).length);
  });
  return `${Math.round((valid.length / answerable.length) * 100)}%`;
}

function summarize(manifest, rows) {
  const n = rows.length;
  const isRetOnly = n > 0 && rows.every((r) => r.reason === 'retrieval_only');
  const ans = rows.filter((r) => r.expectedBehavior === 'answer');
  const hits = ans.filter((r) => r.retrieval.recallAtK === 1).length;
  const ci = wilsonCI(hits, ans.length);
  const mrr = ans.length ? (ans.reduce((s, r) => s + r.retrieval.mrr, 0) / ans.length).toFixed(3) : '0.000';
  const avgFiller = n ? (rows.reduce((s, r) => s + (r.retrieval.fillerRate || 0), 0) / n).toFixed(2) : '0.00';

  let passCol = 'N/A (ret-only)';
  let absCol = 'N/A (ret-only)';
  let citeCol = 'N/A (ret-only)';
  if (!isRetOnly) {
    const passed = rows.filter((r) => r.passed).length;
    const lucky = rows.filter((r) => r.passed && r.expectedBehavior === 'answer' && r.retrieval.fillerRate === 1 && r.retrieval.recallAtK === 0).length;
    passCol = `${passed - lucky}/${n} real (${lucky} lucky)`;
    const refQs = rows.filter((r) => r.expectedBehavior === 'refuse');
    const refOk = refQs.filter((r) => r.passed).length;
    absCol = refQs.length ? `${refOk}/${refQs.length}` : '0/0';
    citeCol = citationValidRate(rows);
  }

  const lats = rows.map((r) => r.latencyMs?.total || 0);
  const suiteLabel = n === 64 ? 'all (64)' : n === 46 ? 'dev (46)' : n === 18 ? 'test (18)' : `slice (${n})`;

  return {
    'Run ID': manifest.runId,
    Suite: suiteLabel,
    N: n,
    'Recall@6 (CI)': `${hits}/${ans.length} [${ci.low}..${ci.high}]`,
    MRR: mrr,
    'Filler Rate': avgFiller,
    'Real Pass vs Lucky Pass': passCol,
    Abstention: absCol,
    'Citation Valid %': citeCol,
    'p50/p95 ms': `${pct(lats, 50)} / ${pct(lats, 95)}`,
  };
}

function main() {
  const [aArg, bArg] = process.argv.slice(2);
  if (!aArg || !bArg) {
    console.error('Usage: npm run eval:compare -- <runA> <runB>');
    process.exit(1);
  }
  const a = loadRun(aArg);
  const b = loadRun(bArg);

  if (a.manifest.datasetHash !== b.manifest.datasetHash) {
    console.error(`REFUSED: Dataset hash mismatch (${a.manifest.datasetHash} vs ${b.manifest.datasetHash}).`);
    process.exit(1);
  }
  if (a.manifest.graderHash !== b.manifest.graderHash) {
    console.error(`REFUSED: Grader hash mismatch (${a.manifest.graderHash} vs ${b.manifest.graderHash}).`);
    process.exit(1);
  }
  if (a.rows.length !== b.rows.length) {
    console.warn(`WARNING: Suite/question count mismatch (${a.rows.length} vs ${b.rows.length} Qs). Direct comparison is approximate.`);
  }

  console.table([summarize(a.manifest, a.rows), summarize(b.manifest, b.rows)]);
}

main();
