/**
 * SolRouter SDK - TEE wire format v3 (`3.0-xchacha`).
 *
 * X25519 ECDH -> HKDF-SHA256 -> XChaCha20-Poly1305. The AEAD additional data
 * is the UTF-8 bytes of the version string. Tampered ciphertext throws.
 * This file must match tee-service/src/v3Crypto.js byte for byte on the wire.
 */

import { Buffer } from 'node:buffer';
import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import { x25519 } from '@noble/curves/ed25519';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { fetchRead } from './read.js';
import { verifyTeeAttestation, type TeeAttestation } from './attestation.js';
import type { EncryptedData } from './types.js';

export const ENCRYPTION_VERSION = '3.0-xchacha';
export const ENCRYPTION_ALGORITHM = 'X25519-XChaCha20-Poly1305';

/** HKDF domain separation. Changing this breaks every deployed v3 client. */
const HKDF_INFO = new TextEncoder().encode('solrouter-tee-v3');
const AAD = new TextEncoder().encode(ENCRYPTION_VERSION);
/** 24 bytes is what makes random nonces safe with no counter or state. */
const NONCE_BYTES = 24;

export interface EncryptAttestationOptions {
  /** Verify TDX attestation before using the served TEE key. */
  verify?: boolean;
  /** Optional PCCS URL passed to @phala/dcap-qvl. */
  pccsUrl?: string;
  /** Optional whole-operation collateral timeout in milliseconds. */
  timeoutMs?: number;
}

// Session keypair. It is ephemeral, in-memory only, and reset by clearSession().
let sessionKeypair: { privateKey: Uint8Array; publicKey: Uint8Array } | null = null;

// Cached TEE public key, keyed by baseUrl. Each backend publishes its own key.
const cachedTeePublicKeys = new Map<string, Uint8Array>();

// Keys that completed attestation verification in this process. The map value
// is the verified key, so a key rotation cannot reuse an earlier verification.
const verifiedTeePublicKeys = new Map<string, string>();

/** A raw DH output must never be used directly as a symmetric key. */
function deriveKey(sharedSecret: Uint8Array): Uint8Array {
  return hkdf(sha256, sharedSecret, undefined, HKDF_INFO, 32);
}

function getSessionKeypair(): { privateKey: Uint8Array; publicKey: Uint8Array } {
  if (!sessionKeypair) {
    const privateKey = x25519.utils.randomSecretKey();
    const publicKey = x25519.getPublicKey(privateKey);
    sessionKeypair = { privateKey, publicKey };
  }
  return sessionKeypair;
}

// Optional key pinning. Public-key comparison, so byte equality is enough.
function assertPinnedKey(fetched: Uint8Array, expectedBase64: string | undefined, baseUrl: string): void {
  if (!expectedBase64) return;
  const expected = Buffer.from(expectedBase64, 'base64');
  if (expected.length !== fetched.length || !Buffer.from(fetched).equals(expected)) {
    throw new Error(
      `SolRouter: TEE public key served by ${baseUrl}/tee/public-key does not match the pinned teePublicKey. ` +
      `Refusing to encrypt because the backend may be substituting keys (possible MITM).`
    );
  }
}

/**
 * Fetch the TEE public key from the server.
 * @param retryReads - Retry transient read responses (default: true)
 * @param expectedPublicKey - Optional base64 key to pin; throws on mismatch
 */
export async function fetchTeePublicKey(
  baseUrl: string,
  retryReads = true,
  expectedPublicKey?: string,
): Promise<Uint8Array> {
  const cached = cachedTeePublicKeys.get(baseUrl);
  if (cached) {
    assertPinnedKey(cached, expectedPublicKey, baseUrl);
    return cached;
  }

  // No fallback: if the TEE is unreachable we refuse to encrypt rather than
  // use a guessable key.
  const response = await fetchRead(`${baseUrl}/tee/public-key`, undefined, retryReads);
  if (!response.ok) {
    throw new Error(
      `Cannot fetch TEE public key from ${baseUrl}/tee/public-key (status ${response.status}). ` +
      `Refusing to encrypt because this would risk sending plaintext or encrypting to a guessable key.`
    );
  }
  const data = await response.json() as { publicKey?: string };
  if (!data?.publicKey) {
    throw new Error('TEE /public-key response missing publicKey field');
  }
  const teePublicKey = new Uint8Array(Buffer.from(data.publicKey, 'base64'));
  if (teePublicKey.length !== 32) {
    throw new Error(`TEE /public-key response malformed: expected 32 bytes, got ${teePublicKey.length}`);
  }
  // Verify the pin before caching so a mismatched key never poisons the cache.
  assertPinnedKey(teePublicKey, expectedPublicKey, baseUrl);
  cachedTeePublicKeys.set(baseUrl, teePublicKey);
  return teePublicKey;
}

/** Forget a cached TEE key after a key-mismatch response or operator rotation. */
export function forgetTeePublicKey(baseUrl: string): void {
  cachedTeePublicKeys.delete(baseUrl);
  verifiedTeePublicKeys.delete(baseUrl);
}

/** Fetch the TDX attestation envelope exposed by the backend. */
export async function fetchTeeAttestation(baseUrl: string, retryReads = true): Promise<TeeAttestation> {
  const response = await fetchRead(`${baseUrl}/tee/attestation`, undefined, retryReads);
  if (!response.ok) {
    throw new Error(
      `Cannot fetch TEE attestation from ${baseUrl}/tee/attestation (status ${response.status}). ` +
      `Refusing to encrypt with attestation verification enabled.`
    );
  }
  const data = await response.json() as TeeAttestation;
  if (!data || typeof data !== 'object') {
    throw new Error('TEE /attestation response was not an object');
  }
  return data;
}

async function verifyServedTeeKey(
  baseUrl: string,
  teePublicKey: Uint8Array,
  retryReads: boolean,
  attestation: EncryptAttestationOptions,
): Promise<void> {
  const keyBase64 = Buffer.from(teePublicKey).toString('base64');
  if (verifiedTeePublicKeys.get(baseUrl) === keyBase64) return;

  const envelope = await fetchTeeAttestation(baseUrl, retryReads);
  await verifyTeeAttestation({
    attestation: envelope,
    expectedTeePublicKey: teePublicKey,
    pccsUrl: attestation.pccsUrl,
    timeoutMs: attestation.timeoutMs,
  });
  verifiedTeePublicKeys.set(baseUrl, keyBase64);
}

/**
 * Encrypt a message for the TEE with XChaCha20-Poly1305.
 *
 * @param message - The plaintext message to encrypt
 * @param baseUrl - API base URL (for fetching the TEE public key)
 * @param retryReads - Retry transient public-key read responses (default: true)
 * @param expectedTeePublicKey - Optional base64 key to pin; throws on mismatch
 * @param attestation - Optional TDX attestation verification settings
 * @returns Encrypted data bundle. ephemeralPrivateKey is local decrypt state and is never packaged.
 */
export async function encrypt(
  message: string,
  baseUrl: string,
  retryReads = true,
  expectedTeePublicKey?: string,
  attestation?: EncryptAttestationOptions,
): Promise<EncryptedData> {
  const { privateKey, publicKey } = getSessionKeypair();
  const teePublicKey = await fetchTeePublicKey(baseUrl, retryReads, expectedTeePublicKey);

  if (attestation?.verify) {
    await verifyServedTeeKey(baseUrl, teePublicKey, retryReads, attestation);
  }

  const key = deriveKey(x25519.getSharedSecret(privateKey, teePublicKey));
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const sealed = xchacha20poly1305(key, nonce, AAD).encrypt(new TextEncoder().encode(message));

  return {
    ciphertext: Buffer.from(sealed).toString('base64'),
    nonce: Buffer.from(nonce).toString('base64'),
    publicKey: Buffer.from(publicKey).toString('base64'),
    ephemeralPrivateKey: Buffer.from(privateKey).toString('base64'),
    algorithm: ENCRYPTION_ALGORITHM,
    version: ENCRYPTION_VERSION,
  };
}

function assertV3Bundle(encryptedData: EncryptedData): void {
  if (encryptedData.version !== ENCRYPTION_VERSION) {
    throw new Error(`unexpected enclave reply version "${encryptedData.version}"`);
  }
  if (encryptedData.algorithm !== ENCRYPTION_ALGORITHM) {
    throw new Error(`unexpected enclave reply algorithm "${encryptedData.algorithm}"`);
  }
}

/**
 * Decrypt a v3 response from the TEE and return its exact plaintext.
 *
 * The AEAD failure is never swallowed: a tampered or downgraded bundle throws.
 *
 * @param encryptedData - The encrypted response bundle from the TEE
 * @param clientPrivateKey - Base64 ephemeral private key (optional, uses session key)
 */
export async function decrypt(
  encryptedData: EncryptedData,
  clientPrivateKey?: string
): Promise<string> {
  assertV3Bundle(encryptedData);

  const nonce = Buffer.from(encryptedData.nonce, 'base64');
  if (nonce.length !== NONCE_BYTES) {
    throw new Error(`invalid enclave reply nonce length ${nonce.length}`);
  }
  const teePublicKey = Buffer.from(encryptedData.publicKey, 'base64');
  if (teePublicKey.length !== 32) {
    throw new Error(`invalid enclave reply public key length ${teePublicKey.length}`);
  }

  let privateKey: Uint8Array;
  if (clientPrivateKey) {
    privateKey = new Uint8Array(Buffer.from(clientPrivateKey, 'base64'));
  } else if (encryptedData.ephemeralPrivateKey) {
    privateKey = new Uint8Array(Buffer.from(encryptedData.ephemeralPrivateKey, 'base64'));
  } else {
    privateKey = getSessionKeypair().privateKey;
  }

  const key = deriveKey(x25519.getSharedSecret(privateKey, teePublicKey));
  const sealed = new Uint8Array(Buffer.from(encryptedData.ciphertext, 'base64'));
  const plaintext = xchacha20poly1305(key, nonce, AAD).decrypt(sealed);
  // Return the exact plaintext. Response-envelope parsing belongs to SolRouter.chat,
  // not to the cryptographic primitive, and exact plaintext is what the mobile and
  // enclave reference implementations return.
  return new TextDecoder().decode(plaintext);
}

/** Package encrypted data for TEE transmission. The private key never leaves the client. */
export function packageForTEE(encryptedData: EncryptedData): string {
  return JSON.stringify({
    ciphertext: encryptedData.ciphertext,
    nonce: encryptedData.nonce,
    publicKey: encryptedData.publicKey,
    algorithm: ENCRYPTION_ALGORITHM,
    version: ENCRYPTION_VERSION,
  });
}

/** Clear session keys and cached TEE key state (for logout/cleanup). */
export function clearSession(): void {
  sessionKeypair = null;
  cachedTeePublicKeys.clear();
  verifiedTeePublicKeys.clear();
}
