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
  if (chunkSizeTokens <= 0) throw badRequest('chunkSizeTokens must be greater than 0.');
  if (overlapTokens >= chunkSizeTokens) throw badRequest('chunkOverlapTokens must be smaller than chunkSizeTokens.');

  // Join normalized pages once so chunks are never hard-split at page boundaries,
  // while keeping each page's [start, end] character range for page_start/page_end.
  const pageRanges = [];
  const parts = [];
  let cursor = 0;

  for (const p of pages) {
    const pageNum = Number(p.page) || 1;
    const norm = normalizeText(p.text);
    if (!norm) continue;
    if (parts.length > 0) cursor += 2; // '\n\n' separator
    const start = cursor;
    const end = start + norm.length;
    pageRanges.push({ page: pageNum, start, end });
    parts.push(norm);
    cursor = end;
  }

  if (parts.length === 0) return [];
  const fullText = parts.join('\n\n');
  const tokenEntries = [...fullText.matchAll(/\S+/g)].map((m) => ({
    word: m[0],
    start: m.index,
    end: m.index + m[0].length,
  }));
  if (tokenEntries.length === 0) return [];

  const chunks = [];
  const step = chunkSizeTokens - overlapTokens;
  let chunkIndex = 0;

  const pushPart = (entries) => {
    if (entries.length === 0) return;
    const partStart = entries[0].start;
    const partEnd = entries[entries.length - 1].end;
    const overlapping = pageRanges.filter((pr) => pr.end > partStart && pr.start < partEnd);
    const pageStart = overlapping[0]?.page ?? pageRanges[0].page;
    const pageEnd = overlapping[overlapping.length - 1]?.page ?? pageStart;
    chunks.push({
      chunkIndex: chunkIndex++,
      content: entries.map((e) => e.word).join(' '),
      pageStart,
      pageEnd,
    });
  };

  for (let start = 0; start < tokenEntries.length; start += step) {
    const end = Math.min(start + chunkSizeTokens, tokenEntries.length);
    const slice = tokenEntries.slice(start, end);
    let current = [];
    let len = 0;
    for (const item of slice) {
      const add = current.length === 0 ? item.word.length : item.word.length + 1;
      if (current.length > 0 && len + add > MAX_CHUNK_CHARS) {
        pushPart(current);
        current = [item];
        len = item.word.length;
      } else {
        current.push(item);
        len += add;
      }
    }
    pushPart(current);
    if (end >= tokenEntries.length) break;
  }

  return chunks;
}

module.exports = {
  chunkText,
  chunkPages,
};
