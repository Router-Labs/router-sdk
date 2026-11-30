/**
 * Intel TDX attestation verification for the SolRouter enclave.
 *
 * The verifier mirrors SolRouter/dev/backend/verify-attestation.mjs byte for
 * byte for the checks in cross-lane contract C2. DCAP verification uses the
 * optional @phala/dcap-qvl peer. Install that package only in applications
 * that enable attestation verification.
 */

import { Buffer } from 'node:buffer';
import { createHash, createPublicKey, verify as edVerify } from 'node:crypto';

export interface TeeEncryptionProof {
  enclavePubkey?: string;
  enclaveSigR?: string;
  enclaveSigS?: string;
  teePubkey?: string;
  clientPubkey?: string;
  nonce?: string;
  ciphertextHash?: string;
  tdxQuoteHash?: string | null;
  [key: string]: unknown;
}

export interface TeeAttestation {
  teeType?: string;
  teePublicKey?: string;
  teePubkey?: string;
  enclavePubkey?: string;
  tdxQuote?: {
    quote?: string;
    [key: string]: unknown;
  } | null;
  encryptionProof?: TeeEncryptionProof | null;
  [key: string]: unknown;
}

export interface VerifyTeeAttestationInput {
  /** Attestation envelope returned by GET /tee/attestation or POST /tee/process. */
  attestation: TeeAttestation;
  /** The base64 X25519 public key the SDK is about to encrypt to, or its raw bytes. */
  expectedTeePublicKey: string | Uint8Array;
  /** Optional v2 encryption proof. v3 responses normally omit this proof. */
  encryptionProof?: TeeEncryptionProof | null;
  /** The exact base64 ciphertext field covered by a v2 encryption proof. */
  ciphertext?: string;
  /** Model name covered by a v2 encryption proof. */
  model?: string;
  /** Provider name covered by a v2 encryption proof. */
  provider?: string;
  /** Optional PCCS URL passed through to @phala/dcap-qvl. */
  pccsUrl?: string;
  /** Optional whole-operation collateral timeout passed through to @phala/dcap-qvl. */
  timeoutMs?: number;
}

export interface TeeAttestationVerification {
  teePublicKey: string;
  enclavePublicKey: string;
  reportData: string;
  tcbStatus: string;
  advisoryIds: string[];
  checks: {
    dcap: true;
    reportDataBinding: true;
    keyMatch: true;
    encryptionProofSignature?: true;
    quoteHashCommitment?: true;
  };
}

export type TeeAttestationFailureCode =
  | 'dcap_unavailable'
  | 'dcap_verification_failed'
  | 'tcb_status_not_up_to_date'
  | 'missing_tdx_quote'
  | 'invalid_tdx_quote'
  | 'missing_report_data'
  | 'missing_tee_pubkey'
  | 'invalid_tee_pubkey'
  | 'missing_enclave_pubkey'
  | 'invalid_enclave_pubkey'
  | 'invalid_expected_tee_pubkey'
  | 'report_data_mismatch'
  | 'tee_key_mismatch'
  | 'missing_proof_context'
  | 'invalid_proof_context'
  | 'invalid_encryption_proof'
  | 'encryption_proof_signature_mismatch'
  | 'quote_hash_mismatch';

export class TeeAttestationError extends Error {
  readonly code: TeeAttestationFailureCode;
  readonly tcbStatus?: string;
  readonly advisoryIds?: string[];

  constructor(
    code: TeeAttestationFailureCode,
    message: string,
    options: { cause?: unknown; tcbStatus?: string; advisoryIds?: string[] } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'TeeAttestationError';
    this.code = code;
    this.tcbStatus = options.tcbStatus;
    this.advisoryIds = options.advisoryIds;
  }
}

type DcapVerify = typeof import('@phala/dcap-qvl').getCollateralAndVerify;

const sha256 = (data: Buffer | string) => (
  typeof data === 'string'
    ? createHash('sha256').update(data, 'utf8').digest()
    : createHash('sha256').update(data).digest()
);
const sha512 = (bytes: Buffer) => createHash('sha512').update(bytes).digest();
const ED25519_SPKI_DER_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function fail(
  code: TeeAttestationFailureCode,
  message: string,
  options: { cause?: unknown; tcbStatus?: string; advisoryIds?: string[] } = {},
): never {
  throw new TeeAttestationError(code, message, options);
}

async function loadDcapVerify(): Promise<DcapVerify> {
  try {
    const mod = await import('@phala/dcap-qvl');
    if (typeof mod.getCollateralAndVerify !== 'function') {
      fail('dcap_unavailable', '@phala/dcap-qvl does not export getCollateralAndVerify');
    }
    return mod.getCollateralAndVerify;
  } catch (error) {
    const code = (error as { code?: string }).code;
    const message = error instanceof Error ? error.message : String(error);
    if (code === 'ERR_MODULE_NOT_FOUND' && message.includes('@phala/dcap-qvl')) {
      fail(
        'dcap_unavailable',
        'TDX attestation verification requires the optional @phala/dcap-qvl peer. ' +
        'Install it in the application that enables verifyAttestation.',
        { cause: error },
      );
    }
    throw error;
  }
}

// Find a 64-byte reportData value anywhere in the verified TD report object.
// This intentionally mirrors verify-attestation.mjs, including the depth cap.
function findReportData(obj: unknown, depth = 0): Buffer | null {
  if (!obj || depth > 6 || typeof obj !== 'object') return null;
  const record = obj as Record<string, unknown> & { reportData?: unknown };
  const reportData = record.reportData as { length?: number } | undefined;
  if (reportData && reportData.length === 64) return Buffer.from(reportData as Uint8Array);
  for (const key of Object.keys(record)) {
    const value = record[key];
    if (typeof value === 'object') {
      const found = findReportData(value, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.length > 0);
}

function decodeBase64(
  value: string,
  field: string,
  expectedLength: number | undefined,
  invalidCode: TeeAttestationFailureCode,
): Buffer {
  if (value.length === 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    fail(invalidCode, `${field} is not canonical base64`);
  }
  const bytes = Buffer.from(value, 'base64');
  if (expectedLength !== undefined && bytes.length !== expectedLength) {
    fail(invalidCode, `${field} must decode to ${expectedLength} bytes, got ${bytes.length}`);
  }
  return bytes;
}

function decodeExpectedKey(value: string | Uint8Array): Buffer {
  if (value instanceof Uint8Array) {
    if (value.length !== 32) {
      fail('invalid_expected_tee_pubkey', `expectedTeePublicKey must be 32 bytes, got ${value.length}`);
    }
    return Buffer.from(value);
  }
  return decodeBase64(value, 'expectedTeePublicKey', 32, 'invalid_expected_tee_pubkey');
}

function proofFromAttestation(attestation: TeeAttestation): TeeEncryptionProof | undefined {
  const proof = attestation.encryptionProof;
  return proof && typeof proof === 'object' ? proof : undefined;
}

function rawQuoteFromAttestation(attestation: TeeAttestation): Buffer {
  const quoteHex = attestation.tdxQuote?.quote;
  if (typeof quoteHex !== 'string' || quoteHex.length === 0) {
    fail('missing_tdx_quote', 'attestation.tdxQuote.quote is missing');
  }
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(quoteHex)) {
    fail('invalid_tdx_quote', 'attestation.tdxQuote.quote is not even-length hex');
  }
  return Buffer.from(quoteHex, 'hex');
}

function assertLength(value: string, field: string): void {
  if (value.length > 255) {
    fail('invalid_proof_context', `${field} does not fit the one-byte v2 proof length prefix`);
  }
}

function verifyEncryptionProof(
  proof: TeeEncryptionProof,
  attestation: TeeAttestation,
  input: VerifyTeeAttestationInput,
  enclavePubkey: Buffer,
  teePubkey: Buffer,
): { encryptionProofSignature: true; quoteHashCommitment: true } {
  if (input.ciphertext === undefined || input.model === undefined || input.provider === undefined) {
    fail(
      'missing_proof_context',
      'encryptionProof verification requires the exact ciphertext, model, and provider strings',
    );
  }
  assertLength(input.model, 'model');
  assertLength(input.provider, 'provider');

  const nonce = decodeBase64(firstString(proof.nonce) ?? '', 'encryptionProof.nonce', undefined, 'invalid_encryption_proof');
  const clientPubkey = decodeBase64(
    firstString(proof.clientPubkey) ?? '',
    'encryptionProof.clientPubkey',
    32,
    'invalid_encryption_proof',
  );
  const sigR = decodeBase64(firstString(proof.enclaveSigR) ?? '', 'encryptionProof.enclaveSigR', 32, 'invalid_encryption_proof');
  const sigS = decodeBase64(firstString(proof.enclaveSigS) ?? '', 'encryptionProof.enclaveSigS', 32, 'invalid_encryption_proof');

  // Byte layout copied from verify-attestation.mjs. The ciphertext hash is over
  // the UTF-8 base64 ciphertext string, not over decoded ciphertext bytes.
  const message = Buffer.concat([
    Buffer.from('SOLR-ATTEST-v2'),
    sha256(input.ciphertext),
    teePubkey,
    nonce,
    clientPubkey,
    Buffer.from([input.model.length]),
    Buffer.from(input.model, 'utf8'),
    Buffer.from([input.provider.length]),
    Buffer.from(input.provider, 'utf8'),
  ]);
  const signature = Buffer.concat([sigR, sigS]);
  const publicKey = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_DER_PREFIX, enclavePubkey]),
    format: 'der',
    type: 'spki',
  });
  if (!edVerify(null, message, publicKey, signature)) {
    fail('encryption_proof_signature_mismatch', 'the enclave ed25519 encryption-proof signature is invalid');
  }

  const quoteHash = sha256(JSON.stringify(attestation.tdxQuote)).toString('hex');
  if (quoteHash !== proof.tdxQuoteHash) {
    fail('quote_hash_mismatch', 'sha256(JSON.stringify(attestation.tdxQuote)) does not equal encryptionProof.tdxQuoteHash');
  }

  return { encryptionProofSignature: true, quoteHashCommitment: true };
}

/**
 * Verify a TDX attestation and fail closed on any mismatch.
 *
 * On success the served X25519 key is byte-identical to the key bound into the
 * quote report_data. On failure this function throws TeeAttestationError.
 */
export async function verifyTeeAttestation(
  input: VerifyTeeAttestationInput,
): Promise<TeeAttestationVerification> {
  const { attestation } = input;
  if (!attestation || typeof attestation !== 'object') {
    fail('missing_tdx_quote', 'attestation is missing');
  }

  const proof = input.encryptionProof !== undefined
    ? input.encryptionProof ?? undefined
    : proofFromAttestation(attestation);
  const teePubkeyText = firstString(proof?.teePubkey, attestation.teePubkey, attestation.teePublicKey);
  if (!teePubkeyText) fail('missing_tee_pubkey', 'the attestation does not carry a teePubkey');
  const enclavePubkeyText = firstString(proof?.enclavePubkey, attestation.enclavePubkey);
  if (!enclavePubkeyText) fail('missing_enclave_pubkey', 'the attestation does not carry an enclavePubkey');

  const teePubkey = decodeBase64(teePubkeyText, 'teePubkey', 32, 'invalid_tee_pubkey');
  const enclavePubkey = decodeBase64(enclavePubkeyText, 'enclavePubkey', 32, 'invalid_enclave_pubkey');
  const expectedTeePubkey = decodeExpectedKey(input.expectedTeePublicKey);
  const rawQuote = rawQuoteFromAttestation(attestation);

  // 1. DCAP: genuine Intel TDX hardware and an UpToDate TCB level.
  const getCollateralAndVerify = await loadDcapVerify();
  let verified: Awaited<ReturnType<DcapVerify>>;
  try {
    verified = await getCollateralAndVerify(
      rawQuote,
      input.pccsUrl,
      input.timeoutMs === undefined ? undefined : { timeoutMs: input.timeoutMs },
    );
  } catch (error) {
    fail('dcap_verification_failed', 'Intel DCAP verification failed', { cause: error });
  }
  if (!verified) {
    fail('dcap_verification_failed', 'Intel DCAP verification returned no verified report');
  }
  if (verified.status !== 'UpToDate') {
    fail('tcb_status_not_up_to_date', `TDX TCB status is ${verified.status}, not UpToDate`, {
      tcbStatus: verified.status,
      advisoryIds: verified.advisory_ids ?? [],
    });
  }

  // 2. report_data == sha512("app-data:" || sha256(teePubkey || enclavePubkey)).
  const reportData = findReportData(verified.report);
  if (!reportData) {
    fail('missing_report_data', 'the verified TD report does not contain 64-byte reportData');
  }
  const expectedReportData = sha512(Buffer.concat([
    Buffer.from('app-data:'),
    sha256(Buffer.concat([teePubkey, enclavePubkey])),
  ]));
  if (Buffer.compare(reportData, expectedReportData) !== 0) {
    fail('report_data_mismatch', 'TDX report_data does not bind the attested teePubkey and enclavePubkey');
  }

  // 3. The key used for encryption must be the key bound into the quote.
  if (!teePubkey.equals(expectedTeePubkey)) {
    fail('tee_key_mismatch', 'the served TEE public key differs from the attested teePubkey');
  }

  const proofChecks = proof
    ? verifyEncryptionProof(proof, attestation, input, enclavePubkey, teePubkey)
    : {};

  return {
    teePublicKey: teePubkey.toString('base64'),
    enclavePublicKey: enclavePubkey.toString('base64'),
    reportData: reportData.toString('hex'),
    tcbStatus: verified.status,
    advisoryIds: verified.advisory_ids ?? [],
    checks: {
      dcap: true,
      reportDataBinding: true,
      keyMatch: true,
      ...proofChecks,
    },
  };
}
