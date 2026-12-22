const { badRequest } = require('./errors');

function toVectorLiteral(values, expectedDimension) {
  if (!Array.isArray(values) || values.length !== expectedDimension) {
    throw badRequest(`Embedding dimension mismatch. Expected ${expectedDimension}.`);
  }

  const cleaned = values.map((value) => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
      throw badRequest('Embedding contains non-numeric values.');
    }
    return numeric;
  });

  // L2-normalize so pgvector cosine distance (<=>) is exact.
  const norm = Math.sqrt(cleaned.reduce((sum, val) => sum + val * val, 0));
  const normalized = norm > 0 ? cleaned.map((val) => Number((val / norm).toFixed(7))) : cleaned;

  return `[${normalized.join(',')}]`;
}

module.exports = {
  toVectorLiteral,
};
