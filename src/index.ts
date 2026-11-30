/**
 * @solrouter/sdk
 *
 * Privacy-first AI API client with end-to-end encryption.
 *
 * @example
 * ```typescript
 * import { SolRouter } from '@solrouter/sdk';
 *
 * const client = new SolRouter({
 *   apiKey: 'sk_solrouter_your_key_here'
 * });
 *
 * // Encrypted by default
 * const response = await client.chat('Explain quantum computing');
 * console.log(response.message);
 * ```
 */

export { SolRouter } from './client.js';

export type {
  SolRouterConfig,
  ChatOptions,
  ChatResponse,
  EncryptedData,
  BalanceResponse,
  SkillSummary,
  Skill,
  SkillMatch,
} from './types.js';

// Re-export encryption utilities for advanced use cases
export {
  encrypt,
  decrypt,
  packageForTEE,
  clearSession,
  fetchTeePublicKey,
  fetchTeeAttestation,
  forgetTeePublicKey,
  ENCRYPTION_VERSION,
  ENCRYPTION_ALGORITHM,
} from './encryption.js';
export type { EncryptAttestationOptions } from './encryption.js';

// TDX attestation verification. The DCAP backend is an optional peer.
export { verifyTeeAttestation, TeeAttestationError } from './attestation.js';
export type {
  TeeAttestation,
  TeeAttestationVerification,
  TeeEncryptionProof,
  VerifyTeeAttestationInput,
} from './attestation.js';
