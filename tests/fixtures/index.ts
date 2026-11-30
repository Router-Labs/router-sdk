/**
 * Test fixtures for @solrouter/sdk
 */

import { x25519 } from '@noble/curves/ed25519';

// Mock API responses
export const mockPlainChatResponse = {
  reply: 'This is a test response from the AI model.',
  model: 'nosana:gpt-oss:20b',
  tokenUsage: {
    promptTokens: 10,
    completionTokens: 20,
  },
  cost: 0.0001,
};

export const mockEncryptedChatResponse = {
  encryptedResponse: '', // Will be set dynamically in tests
  attestationHash: 'attest_abc123',
  metadata: {
    model: 'nosana:gpt-oss:20b',
    promptTokens: 10,
    completionTokens: 20,
  },
  cost: 0.0001,
  privacyAttestationId: 'privacy_xyz789',
};

export const mockBalanceResponse = {
  balance_usdc: 10.5432,
  balance_formatted: '$10.5432 USDC',
};

export const TEST_TEE_PRIVATE_KEY = new Uint8Array(32).fill(7);
export const TEST_TEE_PUBLIC_KEY = Buffer.from(x25519.getPublicKey(TEST_TEE_PRIVATE_KEY)).toString('base64');

export const mockTeePublicKeyResponse = {
  publicKey: TEST_TEE_PUBLIC_KEY,
};

// Error responses
export const mockErrorResponse = {
  error: 'Invalid API key',
};

export const mockUnauthorizedResponse = {
  error: 'Unauthorized',
  message: 'Invalid or expired token',
};

// Model mapping expectations: open-source / self-hosted Nosana models only
export const MODEL_MAPPINGS = {
  'gpt-oss-20b': 'nosana:gpt-oss:20b',
  'qwen3-8b': 'nosana:qwen3:8b',
} as const;

// Endpoint mapping expectations: all open-weight models run on the Nosana node
export const ENDPOINT_MAPPINGS = {
  'nosana:': '/nosana',
  'unknown:': '/router',
} as const;

// Test constants
export const TEST_API_KEY = 'sk_solrouter_test_key_1234567890abcdef';
export const TEST_BASE_URL = 'https://test.solrouter.com';
export const DEFAULT_BASE_URL = 'https://api.solrouter.com';

// Mock encrypted data structure
export const mockEncryptedData = {
  ciphertext: 'base64encodedciphertext',
  nonce: 'base64encodednonce',
  publicKey: 'base64encodedpublickey',
  ephemeralPrivateKey: 'base64encodedprivatekey',
  algorithm: 'X25519-XChaCha20-Poly1305',
  version: '3.0-xchacha',
};
