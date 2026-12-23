#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { applyLocalLabEnv, loadSettings, REPO_DIR } = require('./config');

applyLocalLabEnv(loadSettings('baseline'));
process.env.PORT = '4000';
process.env.ENABLE_DOCUMENT_WORKER = 'true';
process.env.DOCUMENT_WORKER_POLL_INTERVAL_MS = '1000';

const LAB_STORAGE = '/tmp/rag-lab-storage';
fs.mkdirSync(LAB_STORAGE, { recursive: true });

const storageService = require(`${REPO_DIR}/src/services/storageService`);
const firebase = require(`${REPO_DIR}/src/config/firebase`);
const documentWorkerService = require(`${REPO_DIR}/src/services/documentWorkerService`);
const app = require(`${REPO_DIR}/src/app`);

storageService.uploadDocumentBuffer = async ({ userId, originalName, buffer }) => {
  const safe = String(originalName || 'doc.pdf').replace(/[^a-zA-Z0-9._-]+/g, '_');
  const storagePath = `${userId}/${Date.now()}-${safe}`;
  const fullPath = path.join(LAB_STORAGE, storagePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, buffer);
  return { storagePath, fileUrl: `local://${storagePath}` };
};
storageService.downloadDocumentBuffer = async (p) => fs.readFileSync(path.join(LAB_STORAGE, p));
storageService.deleteDocumentObject = async (p) => { if (p && fs.existsSync(path.join(LAB_STORAGE, p))) fs.unlinkSync(path.join(LAB_STORAGE, p)); };

firebase.getAuth = () => ({
  verifyIdToken: async () => ({
    email: 'local-lab@rag-testing.local',
    name: 'Local Lab User',
    uid: 'local-lab-uid-1',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  }),
});

app.listen(4000, '127.0.0.1', () => {
  console.log('Local Lab Backend listening on http://localhost:4000');
  documentWorkerService.startDocumentWorker();
});
