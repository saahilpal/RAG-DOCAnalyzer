#!/usr/bin/env node
'use strict';

// Verifies local Postgres, pgvector, Ollama models, and indexes all PDFs
// from evals/data/docs/ for the local eval user.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { applyLocalLabEnv, loadSettings, REPO_DIR, DOCS_DIR } = require('./config');

applyLocalLabEnv(loadSettings('hybrid_rrf_quota'));

const db = require(`${REPO_DIR}/src/database/client`);
const storageService = require(`${REPO_DIR}/src/services/storageService`);
const documentWorkerService = require(`${REPO_DIR}/src/services/documentWorkerService`);

async function main() {
  const pg = await db.query('SELECT version()');
  const vec = await db.query("SELECT extversion FROM pg_extension WHERE extname = 'vector'");
  const tags = await (await fetch(`${process.env.OLLAMA_BASE_URL}/api/tags`)).json();

  let u = await db.query("SELECT id FROM users WHERE email = 'local-eval@rag-testing.local' LIMIT 1");
  if (u.rowCount === 0) {
    u = await db.query("INSERT INTO users (email, name, provider, provider_id) VALUES ('local-eval@rag-testing.local', 'Local Eval', 'local', 'local-eval-1') RETURNING id");
  }
  const userId = u.rows[0].id;

  const reindex = process.argv.includes('--reindex');
  if (reindex) {
    await db.query('DELETE FROM documents WHERE user_id = $1', [userId]);
  }

  storageService.downloadDocumentBuffer = async (p) => fs.readFileSync(path.join(DOCS_DIR, p));

  const pdfs = fs.readdirSync(DOCS_DIR).filter((f) => f.endsWith('.pdf') && !f.startsWith('synth-corrupted') && !f.startsWith('synth-encrypted') && !f.startsWith('synth-over-40') && !f.startsWith('synth-scanned') && !f.startsWith('large-'));
  let indexed = 0;

  for (const file of pdfs) {
    const buf = fs.readFileSync(path.join(DOCS_DIR, file));
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    const ex = await db.query('SELECT id, status FROM documents WHERE user_id = $1 AND document_hash = $2 LIMIT 1', [userId, hash]);
    if (ex.rowCount > 0 && ex.rows[0].status === 'indexed') {
      indexed += 1;
      continue;
    }
    if (ex.rowCount > 0) await db.query('DELETE FROM documents WHERE id = $1', [ex.rows[0].id]);
    await db.query(
      `INSERT INTO documents (user_id, file_name, storage_path, file_url, document_hash, status)
       VALUES ($1, $2, $3, $4, $5, 'processing')`,
      [userId, file, file, `local://${file}`, hash],
    );
    await documentWorkerService.processNextPendingDocument();
    indexed += 1;
  }

  const chunkStats = await db.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(embedding)::int AS with_emb,
            COALESCE(MAX(LENGTH(content)), 0)::int AS max_chars
     FROM chunks c JOIN documents d ON d.id = c.document_id
     WHERE d.user_id = $1`,
    [userId],
  );
  console.log('=== eval:setup ===');
  console.log('Postgres:', pg.rows[0].version.split(',')[0]);
  console.log('pgvector:', vec.rows[0]?.extversion || 'missing');
  console.log('Ollama:  ', (tags.models || []).map((m) => m.name).join(', '));
  console.log('PDFs:    ', `${indexed}/${pdfs.length} indexed`);
  console.log('Chunks:  ', chunkStats.rows[0]);
  await db.closePool();
}

main().catch((e) => { console.error(e); process.exit(1); });
