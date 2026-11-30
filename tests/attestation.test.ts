/**
 * Tests for contract C2 TDX attestation verification.
 * DCAP network verification is mocked; byte-binding and key checks are real.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Buffer } from 'node:buffer';
import { createHash, generateKeyPairSync, sign as edSign } from 'node:crypto';
import { x25519 } from '@noble/curves/ed25519';
import { verifyTeeAttestation, TeeAttestationError } from '../src/attestation.js';
import type { TeeEncryptionProof } from '../src/attestation.js';

const mockGetCollateralAndVerify = vi.hoisted(() => vi.fn());

vi.mock('@phala/dcap-qvl', () => ({
  getCollateralAndVerify: mockGetCollateralAndVerify,
}));

const sha256 = (data: Buffer | string) => createHash('sha256').update(data as never).digest();
const sha512 = (data: Buffer) => createHash('sha512').update(data).digest();
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

const teeKeyBytes = Buffer.alloc(32, 1);
const enclaveKeyBytes = Buffer.alloc(32, 2);
const teeKeyB64 = teeKeyBytes.toString('base64');
const enclaveKeyB64 = enclaveKeyBytes.toString('base64');
// sha512("app-data:" || sha256(0x01*32 || 0x02*32)), computed as a fixed test vector.
const REPORT_DATA_HEX =
  '7c2f8ed2e10eab4204c2abf587ba6017e37cb55de5551e974688bfd7e0821731' +
  '2080f64cc814bce1a78bee2f6d72781829374fde30c860be120d0e2ccf75cc47';
const reportData = Buffer.from(REPORT_DATA_HEX, 'hex');
const tdxQuote = { quote: 'deadbeef', source: 'test' };

function mockDcapReport(data: Buffer, status = 'UpToDate', advisoryIds: string[] = []) {
  mockGetCollateralAndVerify.mockResolvedValue({
    status,
    advisory_ids: advisoryIds,
    report: {
      type: 'td10',
      data: { reportData: data },
    },
  });
}

function baseInput() {
  return {
    attestation: {
      teePublicKey: teeKeyB64,
      enclavePubkey: enclaveKeyB64,
      tdxQuote,
    },
    expectedTeePublicKey: teeKeyB64,
  };
}

function makeV2Proof() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const enclavePubkey = Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32));
  const teePubkey = x25519.getPublicKey(new Uint8Array(32).fill(4));
  const clientPubkey = x25519.getPublicKey(new Uint8Array(32).fill(5));
  const nonce = new Uint8Array(16).fill(6);
  const ciphertext = Buffer.from('ciphertext bytes').toString('base64');
  const model = 'gpt-oss';
  const provider = 'nosana';
  const message = Buffer.concat([
    Buffer.from('SOLR-ATTEST-v2'),
    sha256(ciphertext),
    Buffer.from(teePubkey),
    Buffer.from(nonce),
    Buffer.from(clientPubkey),
    Buffer.from([model.length]),
    Buffer.from(model, 'utf8'),
    Buffer.from([provider.length]),
    Buffer.from(provider, 'utf8'),
  ]);
  const signature = edSign(null, message, privateKey);
  const proof: TeeEncryptionProof = {
    enclavePubkey: b64(enclavePubkey),
    enclaveSigR: b64(signature.subarray(0, 32)),
    enclaveSigS: b64(signature.subarray(32, 64)),
    teePubkey: b64(teePubkey),
    clientPubkey: b64(clientPubkey),
    nonce: b64(nonce),
    ciphertextHash: sha256(ciphertext).toString('hex'),
    tdxQuoteHash: sha256(JSON.stringify(tdxQuote)).toString('hex'),
  };
  const boundReportData = sha512(Buffer.concat([
    Buffer.from('app-data:'),
    sha256(Buffer.concat([Buffer.from(teePubkey), enclavePubkey])),
  ]));
  return { proof, ciphertext, model, provider, teePubkey, enclavePubkey, boundReportData };
}

describe('verifyTeeAttestation()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDcapReport(reportData);
  });

  it('passes DCAP, the exact report_data binding vector, and key match', async () => {
    const result = await verifyTeeAttestation(baseInput());

    expect(result).toMatchObject({
      teePublicKey: teeKeyB64,
      enclavePublicKey: enclaveKeyB64,
      reportData: REPORT_DATA_HEX,
      tcbStatus: 'UpToDate',
      advisoryIds: [],
      checks: { dcap: true, reportDataBinding: true, keyMatch: true },
    });
    expect(mockGetCollateralAndVerify).toHaveBeenCalledTimes(1);
    const [rawQuote, pccsUrl, options] = mockGetCollateralAndVerify.mock.calls[0];
    expect(Buffer.isBuffer(rawQuote)).toBe(true);
    expect((rawQuote as Buffer).toString('hex')).toBe('deadbeef');
    expect(pccsUrl).toBeUndefined();
    expect(options).toBeUndefined();
  });

  it('passes PCCS settings through to @phala/dcap-qvl', async () => {
    await verifyTeeAttestation({
      ...baseInput(),
      pccsUrl: 'https://pccs.example',
      timeoutMs: 4321,
    });

    expect(mockGetCollateralAndVerify).toHaveBeenCalledWith(
      expect.any(Buffer),
      'https://pccs.example',
      { timeoutMs: 4321 },
    );
  });

  it('rejects a non-UpToDate TCB status instead of silently passing it', async () => {
    mockDcapReport(reportData, 'OutOfDate', ['INTEL-SA-00000']);

    await expect(verifyTeeAttestation(baseInput())).rejects.toMatchObject({
      code: 'tcb_status_not_up_to_date',
      tcbStatus: 'OutOfDate',
      advisoryIds: ['INTEL-SA-00000'],
    });
  });

  it('rejects report_data that does not match the key-binding formula', async () => {
    mockDcapReport(Buffer.alloc(64, 0xff));

    await expect(verifyTeeAttestation(baseInput())).rejects.toMatchObject({
      code: 'report_data_mismatch',
    });
  });

  it('rejects when the served key differs from the attested teePubkey', async () => {
    const attackerKey = x25519.getPublicKey(new Uint8Array(32).fill(0x44));

    await expect(verifyTeeAttestation({
      ...baseInput(),
      expectedTeePublicKey: attackerKey,
    })).rejects.toMatchObject({ code: 'tee_key_mismatch' });
  });

  it('rejects when enclavePubkey is absent', async () => {
    const input = baseInput();
    delete input.attestation.enclavePubkey;

    await expect(verifyTeeAttestation(input)).rejects.toMatchObject({
      code: 'missing_enclave_pubkey',
    });
  });

  it('rejects malformed quote hex before calling DCAP', async () => {
    const input = baseInput();
    input.attestation.tdxQuote = { quote: 'not-hex' };

    await expect(verifyTeeAttestation(input)).rejects.toMatchObject({
      code: 'invalid_tdx_quote',
    });
    expect(mockGetCollateralAndVerify).not.toHaveBeenCalled();
  });

  it('wraps DCAP verification failure in a refuse-to-encrypt error', async () => {
    mockGetCollateralAndVerify.mockRejectedValueOnce(new Error('PCCS unavailable'));

    await expect(verifyTeeAttestation(baseInput())).rejects.toMatchObject({
      code: 'dcap_verification_failed',
    });
  });

  it('verifies a v2 encryption-proof signature and quote hash when present', async () => {
    const fixture = makeV2Proof();
    mockDcapReport(fixture.boundReportData);

    const result = await verifyTeeAttestation({
      attestation: {
        teePubkey: fixture.proof.teePubkey,
        enclavePubkey: fixture.proof.enclavePubkey,
        tdxQuote,
      },
      expectedTeePublicKey: fixture.teePubkey,
      encryptionProof: fixture.proof,
      ciphertext: fixture.ciphertext,
      model: fixture.model,
      provider: fixture.provider,
    });

    expect(result.checks).toEqual({
      dcap: true,
      reportDataBinding: true,
      keyMatch: true,
      encryptionProofSignature: true,
      quoteHashCommitment: true,
    });
  });

  it('rejects a tampered v2 encryption-proof signature', async () => {
    const fixture = makeV2Proof();
    mockDcapReport(fixture.boundReportData);
    const sigR = Buffer.from(fixture.proof.enclaveSigR!, 'base64');
    sigR[0] ^= 1;

    await expect(verifyTeeAttestation({
      attestation: {
        teePubkey: fixture.proof.teePubkey,
        enclavePubkey: fixture.proof.enclavePubkey,
        tdxQuote,
      },
      expectedTeePublicKey: fixture.teePubkey,
      encryptionProof: { ...fixture.proof, enclaveSigR: sigR.toString('base64') },
      ciphertext: fixture.ciphertext,
      model: fixture.model,
      provider: fixture.provider,
    })).rejects.toMatchObject({ code: 'encryption_proof_signature_mismatch' });
  });

  it('rejects a v2 quote-hash mismatch', async () => {
    const fixture = makeV2Proof();
    mockDcapReport(fixture.boundReportData);

    await expect(verifyTeeAttestation({
      attestation: {
        teePubkey: fixture.proof.teePubkey,
        enclavePubkey: fixture.proof.enclavePubkey,
        tdxQuote,
      },
      expectedTeePublicKey: fixture.teePubkey,
      encryptionProof: { ...fixture.proof, tdxQuoteHash: '00'.repeat(32) },
      ciphertext: fixture.ciphertext,
      model: fixture.model,
      provider: fixture.provider,
    })).rejects.toMatchObject({ code: 'quote_hash_mismatch' });
  });

  it('requires ciphertext, model, and provider when an encryption proof is present', async () => {
    const fixture = makeV2Proof();
    mockDcapReport(fixture.boundReportData);

    await expect(verifyTeeAttestation({
      attestation: {
        teePubkey: fixture.proof.teePubkey,
        enclavePubkey: fixture.proof.enclavePubkey,
        tdxQuote,
      },
      expectedTeePublicKey: fixture.teePubkey,
      encryptionProof: fixture.proof,
    })).rejects.toMatchObject({ code: 'missing_proof_context' });
  });

  it('throws TeeAttestationError instances', async () => {
    mockDcapReport(Buffer.alloc(64));

    const error = await verifyTeeAttestation(baseInput()).catch((err) => err);

    expect(error).toBeInstanceOf(TeeAttestationError);
    expect(error.code).toBe('report_data_mismatch');
  });
});
