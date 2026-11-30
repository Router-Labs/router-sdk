#!/usr/bin/env node
/**
 * Cross-implementation proof for contract C1.
 *
 * The SDK encrypts a prompt. The enclave's own v3Crypto.js decrypts it.
 * The enclave then encrypts a reply. The SDK decrypts that reply.
 * v3Crypto.js is copied unmodified into this repo only so its bare @noble
 * imports resolve against this package's test dependencies.
 */
import http from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { x25519 } from '@noble/curves/ed25519';
import { encrypt, decrypt, packageForTEE, clearSession } from '../dist/index.js';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const canonicalPath = path.resolve(repoRoot, '../SolRouter/dev/backend/tee-service/src/v3Crypto.js');

if (!existsSync(canonicalPath)) {
  console.error(`missing enclave reference: ${canonicalPath}`);
  process.exit(1);
}
if (!existsSync(path.join(repoRoot, 'dist/index.js'))) {
  console.error('missing dist/index.js; run npm run build first');
  process.exit(1);
}

const source = readFileSync(canonicalPath);
const sourceHash = createHash('sha256').update(source).digest('hex');
const tmpDir = mkdtempSync(path.join(repoRoot, '.v3-proof-'));
const copyPath = path.join(tmpDir, 'v3Crypto.mjs');
writeFileSync(copyPath, source);

function fail(message) {
  throw new Error(message);
}

let server;
try {
  const enclave = await import(pathToFileURL(copyPath).href);
  const teePrivateKey = x25519.utils.randomSecretKey();
  const teePublicKey = x25519.getPublicKey(teePrivateKey);
  const teePublicKeyB64 = Buffer.from(teePublicKey).toString('base64');

  server = http.createServer((req, res) => {
    if (req.url === '/tee/public-key') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ publicKey: teePublicKeyB64 }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  clearSession();
  const prompt = 'SDK → enclave: héllo, sealed 🔒';
  const encrypted = await encrypt(prompt, baseUrl, false);
  const wire = packageForTEE(encrypted);
  const requestBundle = JSON.parse(wire);
  const openedByEnclave = enclave.v3Decrypt(requestBundle, teePrivateKey);
  if (openedByEnclave !== prompt) fail('enclave decrypted a different prompt');

  const replyPayload = JSON.stringify({ response: 'enclave → SDK reply', toolCallsCount: 2 });
  const encryptedReply = enclave.v3Encrypt(replyPayload, requestBundle.publicKey, teePrivateKey, teePublicKeyB64);
  const replyBundle = JSON.parse(encryptedReply);
  const openedBySdk = await decrypt(replyBundle, encrypted.ephemeralPrivateKey);
  if (openedBySdk !== replyPayload) fail(`SDK decrypted a different reply: ${openedBySdk}`);

  const tamperedBytes = Buffer.from(requestBundle.ciphertext, 'base64');
  tamperedBytes[0] ^= 1;
  let tamperRejected = false;
  try {
    enclave.v3Decrypt({ ...requestBundle, ciphertext: tamperedBytes.toString('base64') }, teePrivateKey);
  } catch {
    tamperRejected = true;
  }
  if (!tamperRejected) fail('enclave accepted a tampered ciphertext');

  console.log('v3 cross-implementation proof');
  console.log(`reference: ${canonicalPath}`);
  console.log(`reference sha256: ${sourceHash}`);
  console.log(`SDK → enclave decrypt: OK (${openedByEnclave})`);
  console.log(`enclave → SDK decrypt: OK (${openedBySdk})`);
  console.log('tampered ciphertext rejected by enclave AEAD: OK');
  console.log(`wire version: ${requestBundle.version}; algorithm: ${requestBundle.algorithm}; nonce bytes: ${Buffer.from(requestBundle.nonce, 'base64').length}`);
} finally {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  rmSync(tmpDir, { recursive: true, force: true });
}
