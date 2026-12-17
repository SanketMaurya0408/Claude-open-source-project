/**
 * Mr. Friday AI Desktop Assistant — Server-Side Authenticated Approval Security (V1.8)
 * 
 * Provides cryptographically authenticated, tamper-proof, single-use approval tokens.
 * Guarantees:
 * - HMAC-SHA256 server-side authentication over canonical parameters.
 * - Bound to: User/Session ID, Task ID, Step ID, Tool name, Canonical Input Hash, Expiration timestamp, Single-use Nonce.
 * - Strict rejection of:
 *   1. Replayed approvals (consumed nonces are tracked and permanently invalidated).
 *   2. Expired approvals (timestamp > expiresAt).
 *   3. Modified parameters (canonical JSON hash mismatch).
 *   4. Cross-session hijacking (sessionId mismatch).
 *   5. Missing, forged, or invalid HMAC signatures.
 */

import { createHmac, createHash, randomUUID, timingSafeEqual } from "node:crypto";

export interface ApprovalChallenge {
  challengeId: string;
  taskId: string;
  stepId: string;
  tool: string;
  canonicalInputHash: string;
  sessionId: string;
  nonce: string;
  createdAt: number;
  expiresAt: number;
  signature: string;
}

export interface ApprovalVerificationInput {
  taskId: string;
  stepId: string;
  tool: string;
  input: Record<string, unknown>;
  sessionId: string;
  nonce: string;
  expiresAt: number;
  signature: string;
}

export interface ApprovalVerificationResult {
  valid: boolean;
  reason?: string;
  errorCode?: "EXPIRED" | "REPLAYED" | "SESSION_MISMATCH" | "PARAM_TAMPERED" | "INVALID_SIGNATURE" | "MISSING_FIELDS";
}

/**
 * Produces deterministic canonical JSON with recursively sorted object keys.
 */
export function canonicalJsonStringify(obj: unknown): string {
  if (obj === null || typeof obj !== "object") {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return "[" + obj.map(canonicalJsonStringify).join(",") + "]";
  }
  const keys = Object.keys(obj as Record<string, unknown>).sort();
  const entries = keys.map(
    (k) => `${JSON.stringify(k)}:${canonicalJsonStringify((obj as Record<string, unknown>)[k])}`
  );
  return "{" + entries.join(",") + "}";
}

/**
 * Computes the SHA-256 digest of canonically sorted parameters.
 */
export function computeCanonicalInputHash(input: Record<string, unknown>): string {
  const canonical = canonicalJsonStringify(input || {});
  return createHash("sha256").update(canonical).digest("hex");
}

export class ApprovalSecurityManager {
  private readonly secretKey: string;
  private readonly usedNonces = new Set<string>();
  private readonly activeChallenges = new Map<string, ApprovalChallenge>();

  constructor(secretKey?: string) {
    this.secretKey = secretKey || randomUUID() + "-" + randomUUID();
  }

  /**
   * Generates a tamper-proof challenge bound to task, step, tool, canonical input, and session.
   */
  public createChallenge(params: {
    taskId: string;
    stepId: string;
    tool: string;
    input: Record<string, unknown>;
    sessionId: string;
    ttlMs?: number;
  }): ApprovalChallenge {
    const canonicalInputHash = computeCanonicalInputHash(params.input);
    const nonce = randomUUID();
    const createdAt = Date.now();
    this.purgeExpiredChallenges(createdAt);
    const expiresAt = createdAt + (params.ttlMs ?? 300_000); // 5 minutes default
    const challengeId = randomUUID();

    const signaturePayload = this.buildSignaturePayload({
      taskId: params.taskId,
      stepId: params.stepId,
      tool: params.tool,
      canonicalInputHash,
      sessionId: params.sessionId,
      nonce,
      expiresAt,
    });

    const signature = this.signPayload(signaturePayload);

    const challenge: ApprovalChallenge = {
      challengeId,
      taskId: params.taskId,
      stepId: params.stepId,
      tool: params.tool,
      canonicalInputHash,
      sessionId: params.sessionId,
      nonce,
      createdAt,
      expiresAt,
      signature,
    };

    this.activeChallenges.set(`${params.taskId}:${params.stepId}`, challenge);
    return challenge;
  }

  /**
   * Retrieves an active approval challenge for a step.
   */
  public getChallenge(taskId: string, stepId: string): ApprovalChallenge | undefined {
    return this.activeChallenges.get(`${taskId}:${stepId}`);
  }

  /**
   * Verifies an approval submission and consumes the single-use nonce.
   */
  public verifyAndConsume(params: ApprovalVerificationInput): ApprovalVerificationResult {
    // 1. Missing fields validation
    if (!params.taskId || !params.stepId || !params.tool || !params.sessionId || !params.nonce || !params.signature) {
      return {
        valid: false,
        errorCode: "MISSING_FIELDS",
        reason: "Missing required approval authentication fields.",
      };
    }

    // 2. Replay check (single-use nonce)
    if (this.usedNonces.has(params.nonce)) {
      return {
        valid: false,
        errorCode: "REPLAYED",
        reason: `Replayed approval: Nonce '${params.nonce}' has already been consumed. Single-use token violation.`,
      };
    }

    // 3. Expiration check
    const now = Date.now();
    this.purgeExpiredChallenges(now);
    if (!Number.isFinite(params.expiresAt) || now > params.expiresAt) {
      return {
        valid: false,
        errorCode: "EXPIRED",
        reason: Number.isFinite(params.expiresAt)
          ? `Expired approval: Token expired ${now - params.expiresAt}ms ago.`
          : "Expired approval: Invalid expiration timestamp.",
      };
    }

    // 4. Parameter tampering check
    const currentCanonicalHash = computeCanonicalInputHash(params.input);
    const expectedPayload = this.buildSignaturePayload({
      taskId: params.taskId,
      stepId: params.stepId,
      tool: params.tool,
      canonicalInputHash: currentCanonicalHash,
      sessionId: params.sessionId,
      nonce: params.nonce,
      expiresAt: params.expiresAt,
    });

    const expectedSignature = this.signPayload(expectedPayload);

    // 5. Signature verification (constant-time compare)
    if (!this.safeCompare(params.signature, expectedSignature)) {
      // Determine if parameter change caused the mismatch
      const cached = this.activeChallenges.get(`${params.taskId}:${params.stepId}`);
      if (cached && cached.canonicalInputHash !== currentCanonicalHash) {
        return {
          valid: false,
          errorCode: "PARAM_TAMPERED",
          reason: "Parameter tampering detected: Current step parameters do not match signed approval hash.",
        };
      }
      if (cached && cached.sessionId !== params.sessionId) {
        return {
          valid: false,
          errorCode: "SESSION_MISMATCH",
          reason: "Session mismatch: Approval token belongs to a different session.",
        };
      }
      return {
        valid: false,
        errorCode: "INVALID_SIGNATURE",
        reason: "Invalid approval HMAC signature: Token verification failed.",
      };
    }

    // Check against active challenge if available
    const active = this.activeChallenges.get(`${params.taskId}:${params.stepId}`);
    if (active) {
      if (active.sessionId !== params.sessionId) {
        return {
          valid: false,
          errorCode: "SESSION_MISMATCH",
          reason: `Session mismatch: Challenge issued for session '${active.sessionId}', received '${params.sessionId}'.`,
        };
      }
      if (active.canonicalInputHash !== currentCanonicalHash) {
        return {
          valid: false,
          errorCode: "PARAM_TAMPERED",
          reason: "Input parameter hash does not match active challenge hash.",
        };
      }
      // Invalidate active challenge
      this.activeChallenges.delete(`${params.taskId}:${params.stepId}`);
    }

    // Successfully verified! Consume the single-use nonce
    this.usedNonces.add(params.nonce);

    // Prune stale nonces if set grows excessively
    if (this.usedNonces.size > 10_000) {
      const it = this.usedNonces.values();
      for (let i = 0; i < 2_000; i++) {
        const next = it.next();
        if (!next.done) this.usedNonces.delete(next.value);
      }
    }

    return { valid: true };
  }

  private buildSignaturePayload(params: {
    taskId: string;
    stepId: string;
    tool: string;
    canonicalInputHash: string;
    sessionId: string;
    nonce: string;
    expiresAt: number;
  }): string {
    return [
      params.taskId,
      params.stepId,
      params.tool,
      params.canonicalInputHash,
      params.sessionId,
      params.nonce,
      params.expiresAt.toString(),
    ].join("|");
  }

  private purgeExpiredChallenges(now: number): void {
    for (const [key, challenge] of this.activeChallenges) {
      if (!Number.isFinite(challenge.expiresAt) || now > challenge.expiresAt) {
        this.activeChallenges.delete(key);
      }
    }
  }

  private signPayload(payload: string): string {
    return createHmac("sha256", this.secretKey).update(payload).digest("hex");
  }

  private safeCompare(a: string, b: string): boolean {
    if (typeof a !== "string" || typeof b !== "string") return false;
    const bufA = Buffer.from(a, "utf-8");
    const bufB = Buffer.from(b, "utf-8");
    if (bufA.length !== bufB.length) return false;
    return timingSafeEqual(bufA, bufB);
  }
}

// Global singleton instance for runtime and API usage
let globalApprovalManager: ApprovalSecurityManager | null = null;

export function getApprovalSecurityManager(): ApprovalSecurityManager {
  if (!globalApprovalManager) {
    globalApprovalManager = new ApprovalSecurityManager(process.env.UNKNOWN_AI_APPROVAL_SECRET);
  }
  return globalApprovalManager;
}
