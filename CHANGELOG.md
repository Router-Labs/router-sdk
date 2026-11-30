# Changelog

All notable changes to `@solrouter/sdk` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.0.0] - 2026-11-30

### Breaking changes
- The SDK now speaks only TEE wire format `3.0-xchacha`. Legacy Arcium RescueCipher
  bundles (`1.0` and `2.0-packed31`) are not encrypted or accepted for decryption.
- `packageForTEE()` now emits the exact v3 bundle fields: `ciphertext`, `nonce`,
  `publicKey`, `algorithm`, and `version`. The ciphertext is the raw AEAD ciphertext
  in base64, the nonce is 24 bytes, `algorithm` is `X25519-XChaCha20-Poly1305`, and
  `version` is `3.0-xchacha`.
- `EncryptedData` now requires `algorithm` and `version`. `ephemeralPrivateKey` remains
  local decrypt state and is still excluded from the wire package.
- `decrypt()` rejects missing, legacy, downgraded, or tampered bundles by throwing.
  It no longer attempts to decode RescueCipher field elements.
- `decrypt()` now returns the exact plaintext. JSON response-envelope extraction moved
  into `SolRouter.chat()`, whose returned `message` behavior is unchanged.
- Production encryption dependencies are now `@noble/ciphers`, `@noble/curves`, and
  `@noble/hashes`. `@arcium-hq/client` is no longer a package dependency.

### Added
- X25519 ephemeral key exchange, HKDF-SHA256 with info string `solrouter-tee-v3`,
  and XChaCha20-Poly1305 with AAD `3.0-xchacha` for encrypted prompts and responses.
- `verifyTeeAttestation()` for Intel TDX verification. It DCAP-verifies the quote with
  `@phala/dcap-qvl`, requires TCB status `UpToDate`, checks the report data key binding,
  and enforces byte equality between the served encryption key and the attested key.
- Optional client-side attestation enforcement through `verifyAttestation: true` and
  `attestationOptions`. `@phala/dcap-qvl` is an optional peer, so applications that do
  not enable this path do not install its dependency tree.
- `fetchTeeAttestation()` and `forgetTeePublicKey()` exports.
- One bounded recovery retry for encrypted inference: after HTTP 409 with error
  `tee_key_mismatch`, the SDK forgets the cached key, refetches it, reseals the prompt,
  and retries once.

### Security
- Ciphertexts are authenticated. Tampering now throws during AEAD decryption instead of
  producing garbage plaintext.
- Manual TEE key pinning through `teePublicKey` remains supported and still refuses to
  encrypt on a byte mismatch.

### Verification performed for this entry
- `npm run build` completed `tsc` with exit code 0.
- `npm test` reported `Test Files  5 passed (5)` and `Tests  174 passed (174)`.
- `npm run prove:v3` used the enclave reference
  `SolRouter/dev/backend/tee-service/src/v3Crypto.js` with SHA-256
  `91447f8ed49a1b25bf15db577b2c5fabf2da983783a661f482711e8b4410315b` and reported:
  `SDK → enclave decrypt: OK`, `enclave → SDK decrypt: OK`,
  `tampered ciphertext rejected by enclave AEAD: OK`, and `nonce bytes: 24`.
- `npm ls --omit=dev --all --depth=0` listed only `@noble/ciphers@1.3.0`,
  `@noble/curves@1.9.7`, and `@noble/hashes@1.8.0` as production dependencies.
- This entry records local verification only. The package was not published to npm.

## [1.2.0] - 2026-09-27

The npm 1.2.0 tarball's `dist/` is byte-identical to a build of `585730e`, so it
includes the security fixes below. An earlier version of this file listed them as
unreleased.

### Security
- BRAID no longer sends your prompt in plaintext when encryption is on. The BRAID path
  routes through the plaintext `/agent` endpoint, which has no client-side encryption.
  With encryption enabled (the default) the SDK now throws instead of leaking the prompt.
  Pass `encrypted: false` to use BRAID. This is a runtime behavior change: a BRAID call
  that previously ran with default settings now throws until the caller opts out.
- Added an optional `teePublicKey` config field to pin the TEE X25519 public key. When
  set, the SDK compares the served key to the pin and refuses to encrypt on a mismatch,
  which blocks a compromised backend from substituting its own key. When unset, behavior
  is unchanged and the served key is trusted as before.

### Fixed
- The TEE public-key cache is now keyed by `baseUrl`. A single shared slot returned
  whichever backend was queried first, so a request to a different `baseUrl` could be
  encrypted to the wrong TEE key.
- BRAID requests now forward `systemPrompt`, `useRAG`, `ragCollection`, and
  `useLiveSearch` to the `/agent` endpoint. They were dropped before.
- The encrypted-response path guards a malformed 200 body. A missing or non-string
  `encryptedResponse` now surfaces as a structured `SolRouter API error` instead of a
  raw parser crash out of a paid call.

### Changed
- Default API base is now `https://api.solrouter.com` (was the raw Render origin).
- Safe reads (GET) retry transient failures with bounded exponential backoff and honour
  `Retry-After`. Paid requests are never replayed automatically.
- **Requires Node 20 or later.** Node 18 (end-of-life) cannot load the Arcium dependency
  tree: `rpc-websockets` `require()`s the ESM-only `uuid`.
- Corrected the API-key generation URL in the invalid-key error message to
  `solrouter.com/sdk` (previously pointed at an outdated host).
- Corrected `gpt-oss-20b` pricing in the README to $0.10 / $0.20 per 1M tokens to match
  the backend rate table.
- Rewrote the README: badges, model/pricing/privacy sections, and documentation for the
  `reasoning: 'braid'` option, the `client.skills` API, encryption opt-out, and the
  exported encryption primitives.
- Fixed `package.json` `repository` to point at `Router-Labs/router-sdk`; added `homepage`
  (`docs.solrouter.com`) and `bugs`.

### Added
- `LICENSE` (MIT), `CHANGELOG.md`, `.gitignore`, and a GitHub Actions CI workflow
  (build + test on Node 20, 22, and 24).

## [1.1.0]

### Added
- `client.skills.{list,get,match}`: introspect agentskills.io skills exposed by the backend.
- BRAID structured reasoning via `client.chat(prompt, { reasoning: 'braid' })`, with an
  optional `braidTrace` (GRD id, Mermaid graph, per-node timings) in the response.

### Changed
- Encryption now packs 31 bytes per field element (`version: '2.0-packed31'`) for ~25×
  faster TEE encrypt/decrypt, with a self-describing wire version for backward compatibility.
- Privacy mode is Nosana-only: self-hosted open-weight models (`gpt-oss-20b`, `qwen3-8b`)
  routed to per-model endpoints. No third-party model APIs.
- TEE processing runs on real Intel TDX (Phala dStack); bumped `@arcium-hq/client` to `^0.10.4`.
- API-key validation accepts real-world 44-character keys.

### Security
- Removed the guessable demo X25519 key fallback. If the TEE public key cannot be fetched,
  the SDK now refuses to encrypt rather than encrypting to a derivable key.

## [1.0.1]

### Changed
- Bumped `@arcium-hq/client` from `0.6.4` to `0.9.2`.
- Validate API keys on all routes and reject malformed keys client-side.

## [1.0.0]

### Added
- Initial release of `@solrouter/sdk`: encrypted-by-default `SolRouter` client,
  `client.chat()`, `client.getBalance()`, live web search, RAG options, and a connection
  test script under `examples/`.

[Unreleased]: https://github.com/Router-Labs/router-sdk/compare/v2.0.0...HEAD
[2.0.0]: https://github.com/Router-Labs/router-sdk/compare/v1.2.0...v2.0.0
[1.2.0]: https://github.com/Router-Labs/router-sdk/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/Router-Labs/router-sdk/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/Router-Labs/router-sdk/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/Router-Labs/router-sdk/releases/tag/v1.0.0
