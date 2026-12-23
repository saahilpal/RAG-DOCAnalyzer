const { badRequest } = require('./errors');

function normalizeText(text) {
  return String(text || '')
    .replace(/\r/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[\t ]+/g, ' ')
    .trim();
}

const MAX_CHUNK_CHARS = 2200;

function splitOversizedChunk(words, maxChars = MAX_CHUNK_CHARS) {
  const parts = [];
  let current = [];
  let len = 0;
  for (const w of words) {
    const add = current.length === 0 ? w.length : w.length + 1;
    if (current.length > 0 && len + add > maxChars) {
      parts.push(current.join(' '));
      current = [w];
      len = w.length;
    } else {
      current.push(w);
      len += add;
    }
  }
  if (current.length > 0) parts.push(current.join(' '));
  return parts;
}

function chunkText(text, chunkSizeTokens = 600, overlapTokens = 120) {
  const normalized = normalizeText(text);
  if (!normalized) {
    return [];
  }

  const tokens = normalized.split(/\s+/).filter(Boolean);

  if (chunkSizeTokens <= 0) {
    throw badRequest('chunkSizeTokens must be greater than 0.');
  }

  if (overlapTokens >= chunkSizeTokens) {
    throw badRequest('chunkOverlapTokens must be smaller than chunkSizeTokens.');
  }

  const chunks = [];
  const step = chunkSizeTokens - overlapTokens;
  let chunkIndex = 0;

  for (let start = 0; start < tokens.length; start += step) {
    const end = Math.min(start + chunkSizeTokens, tokens.length);
    const slice = tokens.slice(start, end);
    for (const content of splitOversizedChunk(slice)) {
      if (content) {
        chunks.push({
          chunkIndex,
          content,
        });
        chunkIndex += 1;
      }
    }

    if (end >= tokens.length) {
      break;
    }
  }

  return chunks;
}

module.exports = {
  chunkText,
};
