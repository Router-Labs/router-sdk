/**
 * Tests for the v3 XChaCha20-Poly1305 encryption module.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import { x25519 } from '@noble/curves/ed25519';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import {
  TEST_BASE_URL,
  TEST_TEE_PRIVATE_KEY,
  TEST_TEE_PUBLIC_KEY,
  mockTeePublicKeyResponse,
} from './fixtures/index.js';

const mockVerifyTeeAttestation = vi.hoisted(() => vi.fn());

vi.mock('../src/attestation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/attestation.js')>();
  return {
    ...actual,
    verifyTeeAttestation: mockVerifyTeeAttestation,
  };
});

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

import {
  encrypt,
  decrypt,
  packageForTEE,
  fetchTeePublicKey,
  fetchTeeAttestation,
  clearSession,
  ENCRYPTION_VERSION,
  ENCRYPTION_ALGORITHM,
} from '../src/encryption.js';
import type { EncryptedData } from '../src/types.js';

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const unb64 = (value: string) => new Uint8Array(Buffer.from(value, 'base64'));
const aad = new TextEncoder().encode(ENCRYPTION_VERSION);
const hkdfInfo = new TextEncoder().encode('solrouter-tee-v3');
const teePublicKeyBytes = unb64(TEST_TEE_PUBLIC_KEY);

function deriveKey(sharedSecret: Uint8Array): Uint8Array {
  return hkdf(sha256, sharedSecret, undefined, hkdfInfo, 32);
}

function openClientBundle(bundle: EncryptedData): string {
  const shared = x25519.getSharedSecret(TEST_TEE_PRIVATE_KEY, unb64(bundle.publicKey));
  const plaintext = xchacha20poly1305(
    deriveKey(shared),
    unb64(bundle.nonce),
    aad,
  ).decrypt(unb64(bundle.ciphertext));
  return new TextDecoder().decode(plaintext);
}

function sealTeeResponse(plaintext: string, clientPublicKey: string): EncryptedData {
  const shared = x25519.getSharedSecret(TEST_TEE_PRIVATE_KEY, unb64(clientPublicKey));
  const nonce = crypto.getRandomValues(new Uint8Array(24));
  const sealed = xchacha20poly1305(deriveKey(shared), nonce, aad)
    .encrypt(new TextEncoder().encode(plaintext));
  return {
    ciphertext: b64(sealed),
    nonce: b64(nonce),
    publicKey: TEST_TEE_PUBLIC_KEY,
    algorithm: ENCRYPTION_ALGORITHM,
    version: ENCRYPTION_VERSION,
  };
}

function mockPublicKeySuccess(publicKey = TEST_TEE_PUBLIC_KEY) {
  mockFetch.mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ publicKey }),
  });
}

describe('v3 encryption module', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockVerifyTeeAttestation.mockResolvedValue({
      teePublicKey: TEST_TEE_PUBLIC_KEY,
      enclavePublicKey: b64(new Uint8Array(32).fill(9)),
      reportData: '00'.repeat(64),
      tcbStatus: 'UpToDate',
      advisoryIds: [],
      checks: { dcap: true, reportDataBinding: true, keyMatch: true },
    });
    clearSession();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('encrypt() and packageForTEE()', () => {
    beforeEach(() => {
      mockPublicKeySuccess();
    });

    it('produces the exact v3 wire bundle fields', async () => {
      const result = await encrypt('test message', TEST_BASE_URL);
      const wire = JSON.parse(packageForTEE(result));

      expect(result.version).toBe('3.0-xchacha');
      expect(result.algorithm).toBe('X25519-XChaCha20-Poly1305');
      expect(wire).toEqual({
        ciphertext: result.ciphertext,
        nonce: result.nonce,
        publicKey: result.publicKey,
        algorithm: 'X25519-XChaCha20-Poly1305',
        version: '3.0-xchacha',
      });
      expect(wire.ephemeralPrivateKey).toBeUndefined();
    });

    it('uses a 24-byte nonce and a 32-byte ephemeral public key', async () => {
      const result = await encrypt('test', TEST_BASE_URL);

      expect(Buffer.from(result.nonce, 'base64')).toHaveLength(24);
      expect(Buffer.from(result.publicKey, 'base64')).toHaveLength(32);
      expect(Buffer.from(result.ephemeralPrivateKey!, 'base64')).toHaveLength(32);
    });

    it('decrypts under the enclave key with HKDF-SHA256, the v3 info string, and v3 AAD', async () => {
      const plaintext = 'héllo, sealed 🔒';
      const result = await encrypt(plaintext, TEST_BASE_URL);

      expect(openClientBundle(result)).toBe(plaintext);
    });

    it('reuses the session keypair until clearSession', async () => {
      const first = await encrypt('first', TEST_BASE_URL);
      const second = await encrypt('second', TEST_BASE_URL);
      expect(second.publicKey).toBe(first.publicKey);

      clearSession();
      const third = await encrypt('third', TEST_BASE_URL);
      expect(third.publicKey).not.toBe(first.publicKey);
    });
  });

  describe('decrypt()', () => {
    beforeEach(() => {
      mockPublicKeySuccess();
    });

    it('decrypts a sealed JSON response to the exact plaintext', async () => {
      const encryptedPrompt = await encrypt('prompt', TEST_BASE_URL);
      const responsePlaintext = JSON.stringify({ response: 'AI answer here' });
      const responseBundle = sealTeeResponse(responsePlaintext, encryptedPrompt.publicKey);

      await expect(decrypt(responseBundle, encryptedPrompt.ephemeralPrivateKey)).resolves.toBe(responsePlaintext);
    });

    it('decrypts non-JSON plaintext unchanged', async () => {
      const encryptedPrompt = await encrypt('prompt', TEST_BASE_URL);
      const responseBundle = sealTeeResponse('plain reply', encryptedPrompt.publicKey);

      await expect(decrypt(responseBundle, encryptedPrompt.ephemeralPrivateKey)).resolves.toBe('plain reply');
    });

    it('rejects a tampered ciphertext', async () => {
      const encryptedPrompt = await encrypt('prompt', TEST_BASE_URL);
      const responseBundle = sealTeeResponse('do not alter', encryptedPrompt.publicKey);
      const sealed = Buffer.from(responseBundle.ciphertext, 'base64');
      sealed[0] ^= 1;

      await expect(decrypt({
        ...responseBundle,
        ciphertext: sealed.toString('base64'),
      }, encryptedPrompt.ephemeralPrivateKey)).rejects.toThrow();
    });

    it('rejects a downgrade to an older wire version', async () => {
      const encryptedPrompt = await encrypt('prompt', TEST_BASE_URL);
      const responseBundle = sealTeeResponse('reply', encryptedPrompt.publicKey);

      await expect(decrypt({
        ...responseBundle,
        version: '2.0-packed31',
      }, encryptedPrompt.ephemeralPrivateKey)).rejects.toThrow(/unexpected enclave reply version/);
    });

    it('rejects an unexpected algorithm string', async () => {
      const encryptedPrompt = await encrypt('prompt', TEST_BASE_URL);
      const responseBundle = sealTeeResponse('reply', encryptedPrompt.publicKey);

      await expect(decrypt({
        ...responseBundle,
        algorithm: 'Arcium-RescueCipher',
      }, encryptedPrompt.ephemeralPrivateKey)).rejects.toThrow(/unexpected enclave reply algorithm/);
    });
  });

  describe('fetchTeePublicKey()', () => {
    it('fetches, validates, and caches a 32-byte key per baseUrl', async () => {
      mockPublicKeySuccess();

      const first = await fetchTeePublicKey(TEST_BASE_URL);
      const second = await fetchTeePublicKey(TEST_BASE_URL);

      expect(first).toEqual(teePublicKeyBytes);
      expect(second).toEqual(teePublicKeyBytes);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledWith(`${TEST_BASE_URL}/tee/public-key`);
    });

    it('keys the cache by baseUrl', async () => {
      const urlA = 'https://a.example';
      const urlB = 'https://b.example';
      const keyA = b64(x25519.getPublicKey(new Uint8Array(32).fill(0x11)));
      const keyB = b64(x25519.getPublicKey(new Uint8Array(32).fill(0x22)));
      mockFetch.mockImplementation((url: string) => Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ publicKey: url.startsWith(urlA) ? keyA : keyB }),
      }));

      expect(b64(await fetchTeePublicKey(urlA))).toBe(keyA);
      expect(b64(await fetchTeePublicKey(urlB))).toBe(keyB);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('refuses a malformed served key', async () => {
      mockPublicKeySuccess('short');

      await expect(fetchTeePublicKey(TEST_BASE_URL)).rejects.toThrow(/expected 32 bytes/);
    });

    it('refuses when the key endpoint fails', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500 });

      await expect(fetchTeePublicKey(TEST_BASE_URL)).rejects.toThrow(/Refusing to encrypt/);
    });
  });

  describe('manual TEE key pinning', () => {
    it('accepts a served key that matches the pin', async () => {
      mockPublicKeySuccess();

      const result = await fetchTeePublicKey(TEST_BASE_URL, true, TEST_TEE_PUBLIC_KEY);

      expect(b64(result)).toBe(TEST_TEE_PUBLIC_KEY);
    });

    it('refuses a served key that does not match the pin and does not cache it', async () => {
      const wrongPin = b64(x25519.getPublicKey(new Uint8Array(32).fill(0x33)));
      mockPublicKeySuccess();

      await expect(fetchTeePublicKey(TEST_BASE_URL, true, wrongPin))
        .rejects.toThrow(/does not match the pinned teePublicKey/);

      const result = await fetchTeePublicKey(TEST_BASE_URL, true, TEST_TEE_PUBLIC_KEY);
      expect(b64(result)).toBe(TEST_TEE_PUBLIC_KEY);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('encrypt() refuses before sealing when the pin mismatches', async () => {
      const wrongPin = b64(x25519.getPublicKey(new Uint8Array(32).fill(0x33)));
      mockPublicKeySuccess();

      await expect(encrypt('secret', TEST_BASE_URL, true, wrongPin))
        .rejects.toThrow(/does not match the pinned teePublicKey/);
    });
  });

  describe('attestation-gated encryption', () => {
    it('fetches attestation and verifies the served key before sealing', async () => {
      mockFetch.mockImplementation((url: string) => {
        if (url.endsWith('/tee/public-key')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(mockTeePublicKeyResponse) });
        }
        if (url.endsWith('/tee/attestation')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ teePublicKey: TEST_TEE_PUBLIC_KEY }) });
        }
        return Promise.reject(new Error(`unexpected fetch ${url}`));
      });

      await encrypt('secret', TEST_BASE_URL, true, undefined, {
        verify: true,
        pccsUrl: 'https://pccs.example',
        timeoutMs: 1234,
      });

      expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
        `${TEST_BASE_URL}/tee/public-key`,
        `${TEST_BASE_URL}/tee/attestation`,
      ]);
      expect(mockVerifyTeeAttestation).toHaveBeenCalledWith({
        attestation: { teePublicKey: TEST_TEE_PUBLIC_KEY },
        expectedTeePublicKey: teePublicKeyBytes,
        pccsUrl: 'https://pccs.example',
        timeoutMs: 1234,
      });
    });

    it('refuses to encrypt when attestation verification fails', async () => {
      mockFetch.mockImplementation((url: string) => {
        if (url.endsWith('/tee/public-key')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(mockTeePublicKeyResponse) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ teePublicKey: TEST_TEE_PUBLIC_KEY }) });
      });
      mockVerifyTeeAttestation.mockRejectedValueOnce(new Error('report_data_mismatch'));

      await expect(encrypt('secret', TEST_BASE_URL, true, undefined, { verify: true }))
        .rejects.toThrow('report_data_mismatch');
    });

    it('caches a successful verification for the current key', async () => {
      mockFetch.mockImplementation((url: string) => {
        if (url.endsWith('/tee/public-key')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(mockTeePublicKeyResponse) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ teePublicKey: TEST_TEE_PUBLIC_KEY }) });
      });

      await encrypt('first', TEST_BASE_URL, true, undefined, { verify: true });
      await encrypt('second', TEST_BASE_URL, true, undefined, { verify: true });

      expect(mockVerifyTeeAttestation).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls.filter(([url]) => url.endsWith('/tee/attestation'))).toHaveLength(1);
    });
  });

  describe('fetchTeeAttestation()', () => {
    it('returns the attestation object', async () => {
      const attestation = { teeType: 'INTEL-TDX-PHALA', teePublicKey: TEST_TEE_PUBLIC_KEY };
      mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(attestation) });

      await expect(fetchTeeAttestation(TEST_BASE_URL)).resolves.toEqual(attestation);
      expect(mockFetch).toHaveBeenCalledWith(`${TEST_BASE_URL}/tee/attestation`);
    });

    it('refuses when the attestation endpoint fails', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500 });

      await expect(fetchTeeAttestation(TEST_BASE_URL)).rejects.toThrow(/Refusing to encrypt/);
    });
  });
});
