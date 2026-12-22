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
        chunks.push({ chunkIndex, content });
        chunkIndex += 1;
      }
    }

    if (end >= tokens.length) {
      break;
    }
  }

  return chunks;
}

function chunkPages(pages, chunkSizeTokens = 600, overlapTokens = 120) {
  if (!Array.isArray(pages) || pages.length === 0) return [];
  const wordEntries = [];
  for (const p of pages) {
    const pageNum = Number(p.page) || 1;
    const norm = normalizeText(p.text);
    if (!norm) continue;
    for (const w of norm.split(/\s+/).filter(Boolean)) {
      wordEntries.push({ word: w, page: pageNum });
    }
  }
  if (wordEntries.length === 0) return [];
  if (chunkSizeTokens <= 0) throw badRequest('chunkSizeTokens must be greater than 0.');
  if (overlapTokens >= chunkSizeTokens) throw badRequest('chunkOverlapTokens must be smaller than chunkSizeTokens.');

  const chunks = [];
  const step = chunkSizeTokens - overlapTokens;
  let chunkIndex = 0;

  for (let start = 0; start < wordEntries.length; start += step) {
    const end = Math.min(start + chunkSizeTokens, wordEntries.length);
    const slice = wordEntries.slice(start, end);
    // Split slice if > MAX_CHUNK_CHARS while preserving per-word page tracking
    let curWords = [];
    let curPages = [];
    let len = 0;
    for (const item of slice) {
      const add = curWords.length === 0 ? item.word.length : item.word.length + 1;
      if (curWords.length > 0 && len + add > MAX_CHUNK_CHARS) {
        chunks.push({
          chunkIndex: chunkIndex++,
          content: curWords.join(' '),
          pageStart: curPages[0],
          pageEnd: curPages[curPages.length - 1],
        });
        curWords = [item.word];
        curPages = [item.page];
        len = item.word.length;
      } else {
        curWords.push(item.word);
        curPages.push(item.page);
        len += add;
      }
    }
    if (curWords.length > 0) {
      chunks.push({
        chunkIndex: chunkIndex++,
        content: curWords.join(' '),
        pageStart: curPages[0],
        pageEnd: curPages[curPages.length - 1],
      });
    }
    if (end >= wordEntries.length) break;
  }
  return chunks;
}

module.exports = {
  chunkText,
  chunkPages,
};
