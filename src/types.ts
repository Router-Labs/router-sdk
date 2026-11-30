/**
 * SolRouter SDK Types
 */

export interface SolRouterConfig {
  /** Your SolRouter API key (starts with sk_solrouter_) */
  apiKey: string;
  /** API base URL (defaults to https://api.solrouter.com) */
  baseUrl?: string;
  /** Enable encryption (defaults to true) */
  encrypted?: boolean;
  /** Retry safe GET reads on 429/502/503 (default: true, at most two retries). The only POST replay is one resealed retry after tee_key_mismatch. */
  retryReads?: boolean;
  /**
   * Optional base64 TEE X25519 public key to pin. When set, the SDK compares
   * the key served by GET /tee/public-key to this value and refuses to encrypt
   * on a mismatch (a compromised backend cannot substitute its own key). When
   * unset, the served key is trusted unless verifyAttestation is enabled.
   */
  teePublicKey?: string;
  /**
   * Verify the TDX attestation before encrypting (default: false). This path
   * requires the optional @phala/dcap-qvl peer and refuses to encrypt when the
   * quote, key binding, or TCB status fails verification.
   */
  verifyAttestation?: boolean;
  /** Optional DCAP collateral settings used when verifyAttestation is true. */
  attestationOptions?: {
    /** PCCS URL passed to @phala/dcap-qvl (defaults to the library default). */
    pccsUrl?: string;
    /** Whole-operation collateral timeout in milliseconds. */
    timeoutMs?: number;
  };
}

export interface ChatOptions {
  /** Model to use (defaults to gpt-oss-20b). Privacy mode: self-hosted Nosana open-weight models only. */
  model?: 'gpt-oss-20b' | 'qwen3-8b';
  /** System prompt */
  systemPrompt?: string;
  /** Enable encryption for this request (overrides client setting) */
  encrypted?: boolean;
  /** Conversation ID for multi-turn conversations */
  chatId?: string;
  /** Enable RAG (knowledge base retrieval) */
  useRAG?: boolean;
  /** RAG collection to use */
  ragCollection?: string;
  /** Enable live web search */
  useLiveSearch?: boolean;
  /** Reasoning mode: 'default' for standard, 'braid' for BRAID-guided reasoning */
  reasoning?: 'default' | 'braid';
  /** BRAID-specific options (only used when reasoning is 'braid') */
  braidOptions?: {
    /** Include GRD execution trace in the response */
    includeTrace?: boolean;
    /** Force a specific GRD by ID */
    forceGrdId?: string;
  };
}

export interface ChatResponse {
  /** The AI response message */
  message: string;
  /** Model used for generation */
  model: string;
  /** Token usage statistics */
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  /** Cost of this request in USDC */
  cost?: number;
  /** Whether the request was encrypted */
  encrypted: boolean;
  /** Privacy attestation ID (if encrypted) */
  privacyAttestationId?: string;
  /** BRAID execution trace (when reasoning: 'braid' and braidOptions.includeTrace: true) */
  braidTrace?: {
    grdId: string;
    grdMermaid: string;
    intent: string;
    nodes: Array<{
      nodeId: string;
      label: string;
      type: string;
      status: string;
      durationMs?: number;
      tokensUsed?: number;
    }>;
    totalDurationMs: number;
    totalTokens: number;
    ppd?: number;
  };
}

export interface EncryptedData {
  ciphertext: string;
  nonce: string;
  publicKey: string;
  ephemeralPrivateKey?: string;
  /** AEAD algorithm identifier. Only X25519-XChaCha20-Poly1305 is accepted. */
  algorithm: string;
  /** Wire format version. Only 3.0-xchacha is accepted. */
  version: string;
}

export interface BalanceResponse {
  balance: number;
  balanceFormatted: string;
}

/** Summary returned by GET /skills, one entry per installed SKILL.md */
export interface SkillSummary {
  id: string;
  name: string;
  description: string;
  version: string | null;
  compatibility?: string | null;
  metadata?: Record<string, unknown> | null;
  bodyLength: number;
}

/** Full SKILL.md detail returned by GET /skills/:id */
export interface Skill {
  id: string;
  name: string;
  description: string;
  version: string | null;
  license: string | null;
  compatibility: string | null;
  metadata: Record<string, unknown> | null;
  /** Full markdown body of SKILL.md (after YAML frontmatter) */
  body: string;
}

/** A matched skill from POST /skills/match, description trimmed for UI */
export interface SkillMatch {
  id: string;
  name: string;
  description: string;
}
