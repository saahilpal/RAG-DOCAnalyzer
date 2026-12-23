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

const TARGET_CHUNK_CHARS = 1600;

function normalizeLine(s) {
  return String(s || '').replace(/[\t ]+/g, ' ').trim();
}

function isHeadingOrClause(line) {
  return /^(?:Rule|Section|Clause|Article|Chapter|Part|Table|Figure)\s+\d+|^\d+(?:\.\d+){0,3}[).:\s]|^[A-Z][A-Z0-9\s\-–:]{4,60}$/.test(line);
}

function isTableRow(line) {
  if (!line || line.length > 140) return false;
  if (/\|/.test(line)) return true;
  const numMatches = line.match(/\b\d+(?:\.\d+)?%?\b/g) || [];
  return numMatches.length >= 2 && line.length <= 120;
}

function groupStructuredBlocks(pages) {
  const lines = [];
  for (const p of pages) {
    const pageNum = Number(p.page) || 1;
    for (const rawLine of String(p.text || '').replace(/\r/g, '\n').split('\n')) {
      const text = normalizeLine(rawLine);
      if (text) lines.push({ text, page: pageNum });
    }
  }
  if (lines.length === 0) return [];

  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    if (isTableRow(lines[i].text)) {
      const tbl = [lines[i]];
      i += 1;
      while (i < lines.length && isTableRow(lines[i].text)) {
        tbl.push(lines[i]);
        i += 1;
      }
      let cur = [];
      let len = 0;
      for (const row of tbl) {
        const add = cur.length === 0 ? row.text.length : row.text.length + 1;
        if (cur.length > 0 && len + add > MAX_CHUNK_CHARS) {
          blocks.push({ text: cur.map((r) => r.text).join('\n'), pageStart: cur[0].page, pageEnd: cur[cur.length - 1].page, isTable: true });
          cur = [row];
          len = row.text.length;
        } else {
          cur.push(row);
          len += add;
        }
      }
      if (cur.length > 0) {
        blocks.push({ text: cur.map((r) => r.text).join('\n'), pageStart: cur[0].page, pageEnd: cur[cur.length - 1].page, isTable: true });
      }
      continue;
    }

    if (isHeadingOrClause(lines[i].text) && i + 1 < lines.length) {
      const combined = `${lines[i].text}\n${lines[i + 1].text}`;
      if (combined.length <= MAX_CHUNK_CHARS) {
        blocks.push({ text: combined, pageStart: lines[i].page, pageEnd: lines[i + 1].page, isTable: false });
        i += 2;
        continue;
      }
    }

    const line = lines[i];
    if (line.text.length <= MAX_CHUNK_CHARS) {
      blocks.push({ text: line.text, pageStart: line.page, pageEnd: line.page, isTable: false });
    } else {
      for (let off = 0; off < line.text.length; off += MAX_CHUNK_CHARS - 200) {
        blocks.push({ text: line.text.slice(off, off + MAX_CHUNK_CHARS), pageStart: line.page, pageEnd: line.page, isTable: false });
      }
    }
    i += 1;
  }
  return blocks;
}

function chunkPages(pages, chunkSizeTokens = 600, overlapTokens = 120) {
  if (!Array.isArray(pages) || pages.length === 0) return [];
  if (chunkSizeTokens <= 0) throw badRequest('chunkSizeTokens must be greater than 0.');
  if (overlapTokens >= chunkSizeTokens) throw badRequest('chunkOverlapTokens must be smaller than chunkSizeTokens.');

  const blocks = groupStructuredBlocks(pages);
  if (blocks.length === 0) return [];

  // Pack table and heading+clause blocks up to TARGET_CHUNK_CHARS (capped at MAX_CHUNK_CHARS),
  // carrying 1 trailing prose block as overlap while preserving page_start / page_end.
  const chunks = [];
  let chunkIndex = 0;
  let curBlocks = [];
  let curLen = 0;

  const flush = () => {
    if (curBlocks.length === 0) return;
    chunks.push({
      chunkIndex: chunkIndex++,
      content: curBlocks.map((b) => b.text).join(' '),
      pageStart: curBlocks[0].pageStart,
      pageEnd: curBlocks[curBlocks.length - 1].pageEnd,
    });
  };

  for (const b of blocks) {
    const add = curBlocks.length === 0 ? b.text.length : b.text.length + 1;
    if (curBlocks.length > 0 && (curLen + add > TARGET_CHUNK_CHARS || curLen + add > MAX_CHUNK_CHARS)) {
      flush();
      const tail = curBlocks[curBlocks.length - 1];
      if (!tail.isTable && !b.isTable && tail.text.length + b.text.length + 1 <= MAX_CHUNK_CHARS) {
        curBlocks = [tail, b];
        curLen = tail.text.length + 1 + b.text.length;
      } else {
        curBlocks = [b];
        curLen = b.text.length;
      }
    } else {
      curBlocks.push(b);
      curLen += add;
    }
  }
  flush();
  return chunks;
}

module.exports = {
  chunkText,
  chunkPages,
};
