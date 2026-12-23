'use strict';

// Loads eval settings, freezes hashes for dataset/grader/settings, and builds
// the run manifest so every result file is self-describing and reproducible.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execSync } = require('child_process');

const EVALS_DIR = path.join(__dirname, '..');
const REPO_DIR = path.join(EVALS_DIR, '..');
const DOCS_DIR = path.join(EVALS_DIR, 'data', 'docs');
const QUESTIONS_DIR = path.join(EVALS_DIR, 'data', 'questions');
const RESULTS_DIR = path.join(EVALS_DIR, 'results');
const REPORTS_DIR = path.join(EVALS_DIR, 'reports');
const SETTINGS_PATH = path.join(EVALS_DIR, 'config', 'settings.json');
const THRESHOLDS_PATH = path.join(EVALS_DIR, 'config', 'thresholds.json');

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').slice(0, 16);
}

function sha256Object(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16);
}

function applyLocalLabEnv(settings) {
  process.env.NODE_ENV = 'development';
  process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:5433/rag_eval';
  process.env.SUPABASE_URL = 'http://127.0.0.1:5433';
  process.env.SUPABASE_SERVICE_KEY = 'local-eval-dummy';
  process.env.GEMINI_API_KEY = 'local-eval-dummy';
  process.env.JWT_SECRET = 'local-eval-secret-key-at-least-32-chars';
  process.env.CORS_ORIGIN = 'http://localhost:3000';
  process.env.RETRIEVAL_MODE = settings.retrievalMode || 'hybrid';
  process.env.LLM_PROVIDER = 'ollama';
  process.env.EMBEDDING_PROVIDER = 'ollama';
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
  process.env.OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'qwen3.5:9b-nvfp4';
  process.env.OLLAMA_EMBEDDING_MODEL = settings.embeddingModel || 'nomic-embed-text';
  process.env.OLLAMA_NUM_CTX = '16384';
  process.env.OLLAMA_SEED = '42';
  process.env.RAG_TOP_K = String(settings.topK || 6);
  process.env.RAG_CHUNK_TOKENS = String(settings.chunkTokens || 1000);
  process.env.RAG_CHUNK_OVERLAP_TOKENS = String(settings.chunkOverlap || 200);
  process.env.RAG_CANDIDATE_PAGE_SIZE = String(settings.candidateSize || 24);
  process.env.AI_TIMEOUT_MS = '120000';
  process.env.ENABLE_DOCUMENT_WORKER = 'false';
}

function getGitInfo() {
  try {
    const commit = execSync('git rev-parse --short HEAD', { cwd: REPO_DIR, encoding: 'utf8' }).trim();
    const dirty = execSync('git status --porcelain src/', { cwd: REPO_DIR, encoding: 'utf8' }).trim().length > 0;
    return { commit, dirty };
  } catch {
    return { commit: 'unknown', dirty: true };
  }
}

function loadSettings(name = 'baseline') {
  const all = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
  if (!all[name]) throw new Error(`Unknown config "${name}". Available: ${Object.keys(all).join(', ')}`);
  return all[name];
}

function buildManifest({ runId, tag, configName, settings, datasetPath, datasetHash, graderHash, dbInfo }) {
  const git = getGitInfo();
  return {
    recordType: 'manifest',
    runId,
    timestamp: new Date().toISOString(),
    tag,
    configName,
    gitCommit: git.commit,
    gitDirtySrc: git.dirty,
    settings,
    settingsHash: sha256Object(settings),
    datasetFile: path.basename(datasetPath),
    datasetHash,
    graderHash,
    llmModel: `ollama:${process.env.OLLAMA_MODEL || 'qwen3.5:9b-nvfp4'}`,
    embeddingModel: `ollama:${settings.embeddingModel}`,
    seed: 42,
    temperature: 0,
    numCtx: 16384,
    database: dbInfo,
    machine: `${os.arch()} ${os.cpus().length}c ${Math.round(os.totalmem() / 1e9)}GB`,
    os: `${os.platform()} ${os.release()}`,
    nodeVersion: process.version,
  };
}

module.exports = {
  EVALS_DIR,
  REPO_DIR,
  DOCS_DIR,
  QUESTIONS_DIR,
  RESULTS_DIR,
  REPORTS_DIR,
  THRESHOLDS_PATH,
  sha256File,
  sha256Object,
  applyLocalLabEnv,
  loadSettings,
  buildManifest,
};
