'use strict';

// Retrieval metrics (Recall@k, MRR, nDCG@k, filler rate, doc balance)
// and Wilson 95% confidence intervals for small sample sizes.

function normalizeText(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function findGoldRank(chunks, goldText) {
  const normGold = normalizeText(goldText);
  if (!normGold) return null;
  const probe = normGold.slice(0, 60);
  const idx = chunks.findIndex((c) => normalizeText(c.content).includes(probe));
  return idx >= 0 ? idx + 1 : null;
}

function scoreRetrieval(chunks, goldText, topK = 6) {
  const rank = findGoldRank(chunks.slice(0, topK), goldText);
  const hit = rank !== null ? 1 : 0;
  const rr = rank !== null ? 1 / rank : 0;
  const ndcg = rank !== null ? 1 / Math.log2(rank + 1) : 0;
  const fillerCount = chunks.filter((c) => Number(c.score || 0) === 0).length;
  const docCounts = {};
  for (const c of chunks) docCounts[c.fileName] = (docCounts[c.fileName] || 0) + 1;
  return {
    goldRank: rank,
    recallAtK: hit,
    mrr: Number(rr.toFixed(4)),
    ndcgAtK: Number(ndcg.toFixed(4)),
    fillerRate: chunks.length > 0 ? Number((fillerCount / chunks.length).toFixed(3)) : 0,
    docBalance: docCounts,
  };
}

// Wilson 95% confidence interval for k successes in n trials.
function wilsonCI(k, n, z = 1.96) {
  if (n === 0) return { low: 0, high: 0 };
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const center = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n);
  return {
    low: Number(Math.max(0, (center - margin) / denom).toFixed(3)),
    high: Number(Math.min(1, (center + margin) / denom).toFixed(3)),
  };
}

module.exports = {
  normalizeText,
  findGoldRank,
  scoreRetrieval,
  wilsonCI,
};
