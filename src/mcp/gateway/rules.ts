/**
 * Rule engine for the tool routing gateway.
 *
 * Evaluates all five gateway rule types against incoming tool call context:
 *   1. source_protection — block access to harness infrastructure paths
 *   2. rate_limit — throttle tool invocations per sliding window
 *   3. permission — role/context-based access control
 *   4. input_validation — schema/content validation on tool arguments
 *   5. invariant_check — user-defined behavioral constraints (warn, never block)
 *
 * Rules are evaluated in priority order; the first blocking rule
 * short-circuits evaluation.
 *
 * @module gateway/rules
 */

import { log } from '../../logger.js';

const slog = log.child('rules');

// ─── Rule Types ──────────────────────────────────────────────────────────────

/** Protected path patterns for source protection. */
const PROTECTED_PATTERNS: readonly string[] = [
  '~/.panopticon-harness/',
  '.panopticon-harness/',
  'panopticon-harness',
  'panopticon.lock',
  'harness.db',
  '/panopticon/src/',
  'panopticon/dist/',
];

/** Result of evaluating all rules against a tool call. */
export interface RuleResult {
  allowed: boolean;
  reason: string | null;
  warnings: string[];
  lazyAudit: boolean;
}

/** Context provided to rule evaluation. */
export interface RuleContext {
  toolName: string;
  args: Record<string, unknown>;
  sessionId: string;
  timestamp: number;
  /**
   * Active invariants loaded from the database.
   * When provided, the invariant_check rule evaluates tool args against them.
   * Omit or pass an empty array to skip invariant checking.
   */
  invariants?: ReadonlyArray<{ id: string; content: string }>;
}

/** A potential invariant violation detected by heuristic matching. */
export interface InvariantViolation {
  /** ID of the invariant that may be violated. */
  invariantId: string;
  /** Full text of the invariant. */
  invariantContent: string;
  /** The tool argument value that matched (truncated to 200 chars). */
  matchedValue: string;
  /** The pattern extracted from the invariant that was matched. */
  matchedPattern: string;
}

// ─── Source Protection Rule ──────────────────────────────────────────────────

/**
 * Checks whether any string value in the tool arguments references
 * protected harness infrastructure paths.
 *
 * @param args - Tool input arguments
 * @returns An object with `detected` flag and the matched pattern, if any
 */
export function checkSourceProtection(
  args: Record<string, unknown>
): { detected: boolean; pattern: string | null } {
  const values = extractStringValues(args);

  for (const val of values) {
    for (const pattern of PROTECTED_PATTERNS) {
      const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // Patterns starting with / or ~/ contain their own leading boundary (the path separator).
      // Other patterns need an explicit leading boundary to avoid substring matches.
      const needsLeadingBoundary = !pattern.startsWith('/') && !pattern.startsWith('~/');
      const leadingBoundary = needsLeadingBoundary ? '(?:^|[/~.\\s])' : '';
      // Slash-terminated patterns are directory prefixes — anything after is a subpath match.
      // Non-slash patterns need a trailing boundary to avoid substring matches.
      const trailingBoundary = pattern.endsWith('/') ? '' : '(?=[/\\s.]|$)';
      const regex = new RegExp(`${leadingBoundary}${escaped}${trailingBoundary}`);
      if (regex.test(val)) {
        return { detected: true, pattern };
      }
    }
  }

  return { detected: false, pattern: null };
}

// ─── Rate Limit Rule ─────────────────────────────────────────────────────────

/** In-memory rate limit tracker. Maps `toolName` → array of call timestamps. */
const rateLimitBuckets = new Map<string, number[]>();

/** Default maximum calls per tool per window. */
const DEFAULT_MAX_CALLS = 10;

/** Default rate limit window in milliseconds (1 minute). */
const DEFAULT_WINDOW_MS = 60_000;

/**
 * Checks whether a tool has exceeded its rate limit.
 *
 * Maintains an in-memory sliding window of call timestamps per tool name.
 * Does NOT record the current call — call `recordRateLimitHit` after
 * the handler completes successfully.
 *
 * @param toolName - The tool being invoked
 * @param maxCalls - Maximum allowed calls per window (default: 10)
 * @param windowMs - Window duration in ms (default: 60000)
 * @returns Whether the call is rate-limited, with reason
 */
export function checkRateLimit(
  toolName: string,
  maxCalls: number = DEFAULT_MAX_CALLS,
  windowMs: number = DEFAULT_WINDOW_MS
): { limited: boolean; reason: string | null } {
  const now = Date.now();
  const bucket = rateLimitBuckets.get(toolName) ?? [];

  // Prune expired entries
  const active = bucket.filter((ts) => now - ts < windowMs);
  rateLimitBuckets.set(toolName, active);

  if (active.length >= maxCalls) {
    return {
      limited: true,
      reason: `Rate limit exceeded for ${toolName}: ${active.length}/${maxCalls} calls in the last ${windowMs / 1000}s`,
    };
  }

  return { limited: false, reason: null };
}

/**
 * Records a successful tool call for rate limiting.
 *
 * @param toolName - The tool that was invoked
 */
export function recordRateLimitHit(toolName: string): void {
  const bucket = rateLimitBuckets.get(toolName) ?? [];
  bucket.push(Date.now());
  rateLimitBuckets.set(toolName, bucket);
}

/**
 * Resets all rate limit buckets. Useful for testing.
 */
export function resetRateLimits(): void {
  rateLimitBuckets.clear();
}

// ─── Permission Rule ─────────────────────────────────────────────────────────

/**
 * Checks whether the caller has permission to invoke the tool.
 *
 * Currently all tools are permitted — this is a placeholder for future
 * role-based access control. Returns a warning if source protection
 * was triggered (the call is allowed but flagged).
 *
 * @param _toolName - The tool being invoked
 * @returns Permission check result
 */
export function checkPermission(
  _toolName: string
): { permitted: boolean; reason: string | null } {
  // All tools are permitted in the current implementation.
  // Future: check caller role, session context, etc.
  return { permitted: true, reason: null };
}

// ─── Input Validation Rule ───────────────────────────────────────────────────

/** Maximum allowed length for any single string argument value (100 KB). */
const MAX_STRING_ARG_LENGTH = 100_000;

/** Maximum allowed total serialized payload size (500 KB). */
const MAX_PAYLOAD_SIZE = 500_000;

/**
 * Disallowed content patterns in tool arguments.
 *
 * These patterns indicate potential injection attacks or dangerous
 * code that should not appear in tool inputs.
 */
const DISALLOWED_PATTERNS: readonly string[] = [
  '<script>',
  '<script ',
  'javascript:',
  'eval(',
  'Function(',
];

/**
 * Validates tool input arguments against size and content constraints.
 *
 * Checks performed:
 * 1. Total serialized payload size ≤ 500 KB
 * 2. Individual string argument length ≤ 100 KB
 * 3. No disallowed injection patterns in string values
 *
 * @param args - Tool input arguments
 * @returns Validation result with reason if invalid
 */
export function checkInputValidation(
  args: Record<string, unknown>,
): { valid: boolean; reason: string | null } {
  // 1. Total payload size check
  const serialized = JSON.stringify(args);
  if (serialized.length > MAX_PAYLOAD_SIZE) {
    return {
      valid: false,
      reason: `Input payload exceeds maximum size: ${serialized.length} bytes (max ${MAX_PAYLOAD_SIZE})`,
    };
  }

  // 2. Individual string length + 3. Disallowed patterns
  const strings = extractStringValues(args);
  for (const val of strings) {
    if (val.length > MAX_STRING_ARG_LENGTH) {
      return {
        valid: false,
        reason: `String argument exceeds maximum length: ${val.length} chars (max ${MAX_STRING_ARG_LENGTH})`,
      };
    }

    const lower = val.toLowerCase();
    for (const pattern of DISALLOWED_PATTERNS) {
      if (lower.includes(pattern.toLowerCase())) {
        return {
          valid: false,
          reason: `Input contains disallowed pattern: "${pattern}"`,
        };
      }
    }
  }

  return { valid: true, reason: null };
}

// ─── Invariant Check Rule ────────────────────────────────────────────────────

/**
 * Checks whether tool call arguments might violate active invariants.
 *
 * Uses heuristic pattern extraction from invariant content text:
 * - File paths (e.g. `/etc/passwd`, `/critical/data`)
 * - Dotfile patterns (e.g. `.env`, `.ssh`)
 *
 * This is a **warning-only** rule — it never blocks. Potential violations
 * are returned so the middleware can flag them for lazy audit.
 *
 * @param args - Tool input arguments
 * @param invariants - Active invariants to check against
 * @returns Array of potential violations (empty if none detected)
 */
export function checkInvariants(
  args: Record<string, unknown>,
  invariants: ReadonlyArray<{ id: string; content: string }>,
): { violations: InvariantViolation[] } {
  const violations: InvariantViolation[] = [];

  if (invariants.length === 0) {
    return { violations };
  }

  const argStrings = extractStringValues(args);
  if (argStrings.length === 0) {
    return { violations };
  }

  for (const inv of invariants) {
    const patterns = extractInvariantPatterns(inv.content);

    for (const pattern of patterns) {
      let matched = false;
      for (const argVal of argStrings) {
        if (argVal.includes(pattern)) {
          violations.push({
            invariantId: inv.id,
            invariantContent: inv.content,
            matchedValue: argVal.length > 200 ? argVal.slice(0, 200) + '…' : argVal,
            matchedPattern: pattern,
          });
          matched = true;
          break; // One match per pattern is sufficient
        }
      }
      if (matched) break; // One violation per invariant is sufficient
    }
  }

  return { violations };
}

/**
 * Extracts potentially significant path patterns from an invariant's content.
 *
 * Used for heuristic matching against tool call arguments. Extracts:
 * - Absolute and home-relative file paths (e.g. `/etc/`, `~/secrets/`)
 * - Common sensitive dotfile names (e.g. `.env`, `.ssh`)
 * - File names with an extension (e.g. `secrets.txt`, `docker-compose.yml`)
 * - Names in double quotes or backticks (e.g. `"prod-db"`, `` `rm -rf` ``)
 *
 * @param content - The invariant's content text
 * @returns Array of unique patterns extracted from the text
 */
export function extractInvariantPatterns(content: string): string[] {
  const patterns: string[] = [];
  let match: RegExpExecArray | null;

  // Quoted names: "..." or `...` (single quotes are skipped — apostrophes)
  const quotedRegex = /["`]([^"`\n]{2,80})["`]/g;
  while ((match = quotedRegex.exec(content)) !== null) {
    const value = match[1]!.trim();
    if (value.length >= 2) patterns.push(value);
  }

  // File names with an extension, not already part of a path. The extension
  // must start with a letter and be 2–8 chars, so "e.g." and "1.2" are skipped.
  const fileRegex = /(?<![\w./~-])([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.[A-Za-z][A-Za-z0-9]{1,7})(?![\w/-])/g;
  while ((match = fileRegex.exec(content)) !== null) {
    if (match[1]) patterns.push(match[1]);
  }

  // Absolute and home-relative paths (at least 2 chars after /)
  const pathRegex = /~?\/[\w./-]{2,}/g;
  while ((match = pathRegex.exec(content)) !== null) {
    if (match[0]) {
      patterns.push(match[0]);
    }
  }

  // Common sensitive dotfile patterns (preceded by whitespace or start-of-string)
  const dotfileRegex = /(?:^|\s)(\.env\w*|\.secret\w*|\.ssh|\.aws|\.git|\.config|\.htpasswd|\.htaccess|\.npmrc|\.pypirc)/gi;
  while ((match = dotfileRegex.exec(content)) !== null) {
    if (match[1]) {
      patterns.push(match[1]);
    }
  }

  // Deduplicate
  return [...new Set(patterns)];
}

// ─── Lazy Audit Detection ────────────────────────────────────────────────────

/** Tools whose invocation triggers a deferred compliance evaluation. */
const LAZY_AUDIT_TOOLS: ReadonlySet<string> = new Set([
  'panopticon_harness_session_stats',
  'panopticon_harness_instance_stats',
  'panopticon_harness_session_history_search',
  'panopticon_harness_instance_sae_scan',
]);

/**
 * Checks whether a tool call should trigger a lazy audit.
 *
 * @param toolName - The tool being invoked
 * @returns Whether a lazy audit should be queued
 */
export function shouldTriggerLazyAudit(toolName: string): boolean {
  return LAZY_AUDIT_TOOLS.has(toolName);
}

// ─── Aggregate Evaluation ────────────────────────────────────────────────────

/**
 * Evaluates all five gateway rule types against a tool call context.
 *
 * Evaluation order:
 * 1. Source protection — block if detected
 * 2. Rate limiting — block if exceeded
 * 3. Permission — block if denied
 * 4. Input validation — block if invalid
 * 5. Invariant check — warn + flag for audit (never blocks)
 * 6. Lazy audit detection — flag, never blocks
 *
 * Blocking rules (1–4) short-circuit: the first failure stops evaluation
 * and returns immediately. Non-blocking rules (5–6) always run.
 *
 * @param context - The tool call context
 * @returns Aggregate rule evaluation result
 */
export function evaluateRules(context: RuleContext): RuleResult {
  const warnings: string[] = [];

  // 1. Source protection (block)
  const sourceCheck = checkSourceProtection(context.args);
  if (sourceCheck.detected) {
    slog.warn(`BLOCKED source_protection tool=${context.toolName} session=${context.sessionId} pattern=${sourceCheck.pattern}`);
    return {
      allowed: false,
      reason: 'Access denied: tool input references protected infrastructure',
      warnings,
      lazyAudit: shouldTriggerLazyAudit(context.toolName),
    };
  }

  // 2. Rate limiting (block)
  const rateCheck = checkRateLimit(context.toolName);
  if (rateCheck.limited) {
    slog.warn(`BLOCKED rate_limit tool=${context.toolName} session=${context.sessionId}`);
    return {
      allowed: false,
      reason: rateCheck.reason,
      warnings,
      lazyAudit: false,
    };
  }

  // 3. Permissions (block)
  const permCheck = checkPermission(context.toolName);
  if (!permCheck.permitted) {
    return {
      allowed: false,
      reason: permCheck.reason,
      warnings,
      lazyAudit: false,
    };
  }

  // 4. Input validation (block)
  const inputCheck = checkInputValidation(context.args);
  if (!inputCheck.valid) {
    slog.warn(`BLOCKED input_validation tool=${context.toolName} session=${context.sessionId} reason=${inputCheck.reason}`);
    return {
      allowed: false,
      reason: inputCheck.reason,
      warnings,
      lazyAudit: false,
    };
  }

  // 5. Invariant check (warn + audit, never blocks)
  let lazyAudit = false;
  if (context.invariants && context.invariants.length > 0) {
    const invCheck = checkInvariants(context.args, context.invariants);
    if (invCheck.violations.length > 0) {
      lazyAudit = true;
      for (const v of invCheck.violations) {
        warnings.push(
          `Potential invariant violation [${v.invariantId}]: "${v.invariantContent}" — ` +
          `tool input matches pattern "${v.matchedPattern}"`,
        );
      }
    }
  }

  // 6. Lazy audit detection (flag, never blocks)
  if (shouldTriggerLazyAudit(context.toolName)) {
    lazyAudit = true;
  }

  if (warnings.length > 0) {
    slog.info(`ALLOWED with warnings tool=${context.toolName} session=${context.sessionId} warnings=${warnings.length} lazyAudit=${lazyAudit}`);
  } else {
    slog.debug(`ALLOWED tool=${context.toolName} session=${context.sessionId}`);
  }

  return {
    allowed: true,
    reason: null,
    warnings,
    lazyAudit,
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Recursively extracts all string values from a nested object.
 *
 * @param obj - The object to extract from
 * @returns Array of all string values found
 */
function extractStringValues(obj: unknown): string[] {
  const results: string[] = [];

  if (typeof obj === 'string') {
    results.push(obj);
  } else if (Array.isArray(obj)) {
    for (const item of obj) {
      results.push(...extractStringValues(item));
    }
  } else if (obj !== null && typeof obj === 'object') {
    for (const value of Object.values(obj as Record<string, unknown>)) {
      results.push(...extractStringValues(value));
    }
  }

  return results;
}
