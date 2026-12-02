/**
 * Mr. Friday AI Assistant — Privacy & Security Memory Sanitizer (V1.7)
 * 
 * Enforces Phase 8 privacy rules:
 * - Never stores passwords, API keys, Bearer tokens, or private credentials
 * - Rejects sensitive credential payloads with descriptive security rejections
 * - Scrubs sensitive tokens from general text before memory ingestion
 * - Excludes raw microphone audio / binary buffers from persistence
 */

export interface SanitizationResult {
  allowed: boolean;
  sanitizedText: string;
  rejectionReason?: string;
  hasSensitiveData: boolean;
  isSensitivePersonal?: boolean;
  requiresConsent?: boolean;
  riskCategory?: "credential" | "sensitive_personal" | "safe";
}

export interface SanitizationOptions {
  allowSensitiveWithConsent?: boolean;
  isExplicitConsent?: boolean;
}

// Regex patterns for sensitive credentials & tokens (NEVER stored, even with consent)
const SENSITIVE_PATTERNS: Array<{ name: string; pattern: RegExp; rejectCompletely: boolean }> = [
  // API Keys
  { name: "OpenAI API Key", pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/i, rejectCompletely: true },
  { name: "Google API Key", pattern: /\bAIza[0-9A-Za-z-_]{35,45}\b/i, rejectCompletely: true },
  { name: "Anthropic API Key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/i, rejectCompletely: true },
  { name: "HuggingFace API Token", pattern: /\bhf_[0-9A-Za-z]{16,}\b/i, rejectCompletely: true },
  { name: "Groq API Key", pattern: /\bgsk_[0-9A-Za-z_]{16,}\b/i, rejectCompletely: true },
  { name: "GitHub Personal Access Token", pattern: /\bgh[pousr]_[A-Za-z0-9_]{36,}\b/i, rejectCompletely: true },
  { name: "AWS Access Key", pattern: /\b(AKIA|ABIA|ACCA|ASIA)[A-Z0-9]{16}\b/i, rejectCompletely: true },
  { name: "Bearer Token", pattern: /\bBearer\s+[A-Za-z0-9_\-\.~+\/=]{20,}\b/i, rejectCompletely: true },
  { name: "JSON Web Token (JWT)", pattern: /\beyJ[A-Za-z0-9-_=]+\.[A-Za-z0-9-_=]+\.?[A-Za-z0-9-_.+/=]*\b/i, rejectCompletely: true },
  { name: "Private SSH/RSA Key", pattern: /-----BEGIN (RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/i, rejectCompletely: true },
  
  // Passwords & Credentials
  { name: "Password Assignment", pattern: /\b(?:password|passwd|pwd|passcode|secret_key)\s*[:=]\s*['"]?[^\s,;'"]{4,}['"]?/i, rejectCompletely: true },
  
  // Financial & Sensitive Identification
  { name: "Credit Card Number", pattern: /\b(?:4[0-9]{12}(?:[0-9]{3})?|5[1-5][0-9]{14}|3[47][0-9]{13}|3(?:0[0-5]|[68][0-9])[0-9]{11}|6(?:011|5[0-9]{2})[0-9]{12})\b/, rejectCompletely: true },
  { name: "CVV / Security Code", pattern: /\b(?:cvv|cvc|security code)\s*[:=]?\s*[0-9]{3,4}\b/i, rejectCompletely: true },
  { name: "US SSN", pattern: /\b\d{3}-\d{2}-\d{4}\b/, rejectCompletely: true },
];

// Patterns for Sensitive Personal Information (SPI) - requires explicit consent
const SENSITIVE_PERSONAL_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  // Health & Medical
  {
    name: "Medical / Health Condition",
    pattern: /\b(?:diagnosed with|medical condition|my prescription|prescribed medication|my doctor said|undergoing therapy|mental health diagnosis|clinical depression|schizophrenia|bipolar disorder|cancer treatment|type [12] diabetes|hiv positive|std diagnosis)\b/i
  },
  // Financial Assets & Bank Details
  {
    name: "Financial Income / Bank Details",
    pattern: /(?:bank account(?:\s+number)?\s*[:=]?\s*\d{8,17}|routing number\s*[:=]?\s*\d{9}|(?:my\s+)?(?:annual\s+)?salary\s+(?:is|of)|(?:my\s+)?(?:annual\s+)?income\s+(?:is|of)|net\s+worth\s+is|\$\s*\d{1,3}(?:,\d{3})*(?:\.\d{2})?\s*(?:per\s+year|\/year|salary|annual\s+income))/i
  },
  // Government Identification
  {
    name: "Government Identification",
    pattern: /(?:passport(?:\s+number)?\s*(?:is|[:=])?\s*[A-Z0-9]{6,9}|driver['’]?s\s+license(?:\s+number)?\s*(?:is|[:=])?\s*[A-Z0-9]{5,12}|national\s+id(?:\s+number)?\s*(?:is|[:=])?\s*[A-Z0-9]{6,14})/i
  },
  // Intimate / Sexual Health Details
  {
    name: "Intimate / Sexual Health Details",
    pattern: /\b(?:my sexual orientation is|i am (?:gay|lesbian|bisexual|asexual|pansexual)|sexual health history|contraceptive method)\b/i
  }
];

/**
 * Checks whether text contains Sensitive Personal Information (SPI).
 */
export function isSensitivePersonalInfo(text: string): { isSensitive: boolean; category?: string } {
  const trimmed = (text || "").trim();
  for (const { name, pattern } of SENSITIVE_PERSONAL_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { isSensitive: true, category: name };
    }
  }
  return { isSensitive: false };
}

/**
 * Classifies the risk level of memory content.
 */
export function classifyMemoryRisk(text: string): "credential" | "sensitive_personal" | "safe" {
  const trimmed = (text || "").trim();
  for (const { pattern } of SENSITIVE_PATTERNS) {
    if (pattern.test(trimmed)) return "credential";
  }
  if (/\b(?:my\s+password\s+is|password\s+is\s+['"]?[\S]+)/i.test(trimmed)) {
    return "credential";
  }
  const spi = isSensitivePersonalInfo(trimmed);
  if (spi.isSensitive) return "sensitive_personal";
  return "safe";
}

/**
 * Validates and sanitizes memory content before persistent storage.
 * - If content contains hard credentials, it is rejected entirely.
 * - If content contains sensitive personal info, it requires explicit consent.
 */
export function sanitizeMemoryContent(text: string, options?: SanitizationOptions): SanitizationResult {
  const trimmed = (text || "").trim();
  if (!trimmed) {
    return {
      allowed: false,
      sanitizedText: "",
      rejectionReason: "Memory content cannot be empty.",
      hasSensitiveData: false,
      riskCategory: "safe",
    };
  }

  // 1. Check for hard credential patterns (NEVER stored)
  for (const { name, pattern, rejectCompletely } of SENSITIVE_PATTERNS) {
    if (pattern.test(trimmed)) {
      if (rejectCompletely) {
        return {
          allowed: false,
          sanitizedText: "",
          rejectionReason: `Security Block: Cannot store ${name} in memory. Secrets and credentials must remain private.`,
          hasSensitiveData: true,
          riskCategory: "credential",
        };
      }
    }
  }

  // Check for common password expressions (e.g., "my password is ...")
  if (/\b(?:my\s+password\s+is|password\s+is\s+['"]?[\S]+)/i.test(trimmed)) {
    return {
      allowed: false,
      sanitizedText: "",
      rejectionReason: "Security Block: Plaintext passwords cannot be stored in memory.",
      hasSensitiveData: true,
      riskCategory: "credential",
    };
  }

  // 2. Check for Sensitive Personal Information (SPI) - requires explicit consent
  const spiCheck = isSensitivePersonalInfo(trimmed);
  if (spiCheck.isSensitive) {
    if (!options?.isExplicitConsent) {
      return {
        allowed: false,
        sanitizedText: "",
        rejectionReason: `Consent Required: Sensitive personal information (${spiCheck.category}) cannot be stored without explicit user confirmation.`,
        hasSensitiveData: true,
        isSensitivePersonal: true,
        requiresConsent: true,
        riskCategory: "sensitive_personal",
      };
    }
  }

  // 3. Clean trailing raw audio references or unprintable binary characters
  const clean = trimmed
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "") // strip control characters
    .trim();

  return {
    allowed: true,
    sanitizedText: clean,
    hasSensitiveData: spiCheck.isSensitive,
    isSensitivePersonal: spiCheck.isSensitive,
    riskCategory: spiCheck.isSensitive ? "sensitive_personal" : "safe",
  };
}
