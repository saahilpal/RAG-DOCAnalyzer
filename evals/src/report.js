#!/usr/bin/env node
'use strict';

// Generates a Markdown summary report in evals/reports/<runId>.md from raw JSONL.

const fs = require('fs');
const path = require('path');
const { RESULTS_DIR, REPORTS_DIR } = require('./config');
const { wilsonCI } = require('./metrics');

function main() {
  const runArg = process.argv[2];
  if (!runArg) {
    console.error('Usage: npm run eval:report -- <runId>');
    process.exit(1);
  }
  const file = path.join(RESULTS_DIR, `${runArg}.jsonl`);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const m = lines.find((x) => x.recordType === 'manifest');
  const rows = lines.filter((x) => x.recordType === 'result');

  const byType = {};
  for (const r of rows) {
    const t = (byType[r.type] = byType[r.type] || { type: r.type, count: 0, passed: 0, hits: 0, ans: 0, mrrSum: 0 });
    t.count += 1;
    if (r.passed) t.passed += 1;
    if (r.expectedBehavior === 'answer') {
      t.ans += 1;
      t.hits += r.retrieval.recallAtK;
      t.mrrSum += r.retrieval.mrr;
    }
  }

  let md = `# Eval Report: ${m.runId}\n\n`;
  md += `- **Tag / Config:** \`${m.tag}\` / \`${m.configName}\` (git \`${m.gitCommit}\`, dirty=${m.gitDirtySrc})\n`;
  md += `- **Models (Local Lab):** \`${m.llmModel}\`, \`${m.embeddingModel}\`, \`temp=${m.temperature}\`, \`seed=${m.seed}\`\n`;
  md += `- **Hashes:** dataset=\`${m.datasetHash}\`, grader=\`${m.graderHash}\`, settings=\`${m.settingsHash}\`\n\n`;
  md += `| Type | Count | Passed | Recall@K | MRR | 95% Wilson CI (Pass) |\n|---|---:|---:|---:|---:|---|\n`;
  for (const t of Object.values(byType)) {
    const ci = wilsonCI(t.passed, t.count);
    const rec = t.ans ? (t.hits / t.ans).toFixed(3) : 'N/A';
    const mrr = t.ans ? (t.mrrSum / t.ans).toFixed(3) : 'N/A';
    md += `| ${t.type} | ${t.count} | ${t.passed}/${t.count} | ${rec} | ${mrr} | [${ci.low}..${ci.high}] |\n`;
  }
  const out = path.join(REPORTS_DIR, `${m.runId}.md`);
  fs.writeFileSync(out, md);
  console.log('Saved report:', out);
}

main();
