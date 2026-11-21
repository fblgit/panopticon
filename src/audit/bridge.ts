/**
 * CLI Subprocess Lifecycle Manager — Auditor Bridge.
 *
 * Spawns `claude` CLI subprocesses for audit evaluations.
 * Owns subprocess lifecycle, semaphore, output parsing, and retry logic.
 *
 * The bridge is **type-agnostic**: it doesn't know audit types, just executes
 * requests. The caller (the audit engine or the MCP server) provides fully composed prompts & schemas.
 *
 * @module audit/bridge
 */

import { execFile, type ExecFileException } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from '../logger.js';

const slog = log.child('audit:bridge');

// ─── Inference Cost Logging ──────────────────────────────────────────────────

/** How a single `claude` subprocess invocation ended. */
export type InferenceOutcome =
  | 'ok'
  | 'cli_error'
  | 'non_structured'
  | 'unparseable'
  | 'timeout'
  | 'crash';

/**
 * Record one `claude` subprocess invocation and its cost.
 *
 * Called exactly once per spawn (including retries), whatever the outcome,
 * so every billed inference shows up. `cost=unknown` means the CLI produced
 * no cost figure (timeout/crash/unparseable output).
 *
 * It is logged like every other line: the daemon's stderr is daemon.log, and
 * the MCP server appends its log lines to daemon.log (see logToFile).
 */
export function logInference(
  request: AuditRequest,
  outcome: InferenceOutcome,
  durationMs: number,
  costUsd: number | undefined,
  modelUsage?: Record<string, { costUSD?: number }>,
): void {
  const cost = costUsd === undefined ? 'unknown' : `$${costUsd.toFixed(6)}`;
  const models = modelUsage && Object.keys(modelUsage).length > 0
    ? Object.entries(modelUsage)
      .map(([name, usage]) => `${name}:$${(usage.costUSD ?? 0).toFixed(6)}`)
      .join(',')
    : '-';
  const msg =
    `inference audit=${request.id} session=${request.sessionId ?? '-'} ` +
    `type=${request.type} agent=${request.agentName} model=${request.model} ` +
    `outcome=${outcome} duration=${durationMs}ms cost=${cost} models=${models}`;

  slog.info(msg);
}

// ─── Types ───────────────────────────────────────────────────────────────────

/**
 * Request descriptor for a single audit invocation.
 * Built by the audit engine or the MCP server; consumed by the bridge.
 */
export interface AuditRequest {
  /** Audit record ID (already persisted in DB by the caller). */
  id: string;
  /** Audit type. The bridge is type-agnostic. */
  type: string;
  /** Model tier to use for this audit. */
  model: 'haiku' | 'sonnet' | 'opus';
  /** Claude Code agent name (e.g. 'panopticon-invariant-drift'). */
  agentName: string;
  /** Data payload — only the dynamic session data, not the system prompt. */
  dataPayload: string;
  /** JSON Schema for structured output (`--json-schema`). */
  outputSchema: Record<string, unknown>;
  /** Subprocess timeout in milliseconds. @default 30000 */
  timeoutMs?: number;
  /** Maximum retry attempts on parse failure. @default 1 */
  maxRetries?: number;
  /** Project directory for agent file discovery (cwd for subprocess). */
  projectDir?: string;
  /** Session this audit is attributed to (for cost logging). */
  sessionId?: string;
}

/**
 * Result of an audit subprocess execution.
 */
export interface AuditResult {
  /** Whether the audit produced valid, parseable output. */
  success: boolean;
  /** Parsed JSON from the claude subprocess (when successful). */
  output?: Record<string, unknown>;
  /** Raw stdout from the subprocess (for debugging). */
  rawOutput?: string;
  /** Error description (when `success` is false). */
  error?: string;
  /** Wall-clock duration of the subprocess in milliseconds. */
  durationMs: number;
  /** API cost in USD (extracted from CLI JSON output). */
  costUsd?: number;
  /** Model that actually served the request. */
  model: string;
  /** Number of retries attempted before this result. */
  retryCount: number;
}

/**
 * Counting semaphore for concurrency control.
 */
export interface Semaphore {
  /** Acquire a slot. Resolves when available; rejects after timeout. */
  acquire(timeoutMs?: number): Promise<void>;
  /** Release a previously acquired slot. */
  release(): void;
  /** Number of slots currently available. */
  available(): number;
}

// ─── Internal Types ──────────────────────────────────────────────────────────

/**
 * Shape of the JSON envelope returned by `claude -p --output-format json`.
 */
interface CliJsonEnvelope {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  total_cost_usd?: number;
  duration_ms?: number;
  modelUsage?: Record<string, { costUSD?: number }>;
}

/** Waiter in the semaphore queue. */
interface SemaphoreWaiter {
  resolve: () => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

// ─── AuditBridge Interface ────────────────────────────────────────────────────

/**
 * Result returned by the AuditBridge.executeAudit method.
 *
 * A simplified view of audit execution output, consumed by the engine.
 */
export interface AuditBridgeResult {
  /** Whether the audit produced valid, parseable output. */
  success: boolean;
  /** Parsed JSON output (when successful). */
  output: Record<string, unknown> | null;
  /** Raw stdout from the subprocess (for debugging). */
  rawOutput: string;
  /** Error description (when `success` is false). */
  error: string | null;
  /** Wall-clock duration of the subprocess in milliseconds. */
  durationMs: number;
  /** API cost in USD. */
  costUsd: number;
}

/**
 * Abstraction over the subprocess bridge for audit execution.
 *
 * Consumed by the AuditEngine. Implementations may be the real CLI bridge
 * or a mock for testing.
 */
export interface AuditBridge {
  /** Execute an audit and return the result. */
  executeAudit(
    model: 'haiku' | 'sonnet' | 'opus',
    dataPayload: string,
    outputSchema: Record<string, unknown>,
    timeoutMs: number,
    agentName?: string,
    projectDir?: string,
    /** Session being audited, for cost logging. */
    sessionId?: string,
  ): Promise<AuditBridgeResult>;
}

// ─── Environment ─────────────────────────────────────────────────────────────

/**
 * Environment variables set on every auditor subprocess.
 * Keeps invocations clean, cheap, and side-effect-free.
 *
 * Safe mode disables the user's plugins, hooks, MCP servers, skills and
 * CLAUDE.md, so the auditor can't load Panopticon itself (its hooks would
 * record the auditor as a session, and its tools would tempt it to call
 * them). Unlike `--bare` / `CLAUDE_CODE_SIMPLE`, safe mode keeps normal
 * auth, so audits work with a Claude subscription login, not only an API key.
 */
export const AUDIT_ENV: Record<string, string> = {
  CLAUDE_CODE_SAFE_MODE: '1',
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: 'true',
  CLAUDE_CODE_EFFORT_LEVEL: 'low',
  DISABLE_TELEMETRY: 'true',
  DISABLE_ERROR_REPORTING: 'true',
  CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: 'true',
};

/**
 * Environment variable names that MUST be removed from auditor subprocesses.
 *
 * These contain sensitive Panopticon secrets (auth tokens, internal ports)
 * that the auditor has no need for. Even though `--tools ""` prevents the
 * auditor from acting on leaked values, defense-in-depth demands we never
 * pass them in the first place.
 */
export const SENSITIVE_ENV_KEYS: readonly string[] = [
  'PANOPTICON_TOKEN',
  'PANOPTICON_PORT',
  'PANOPTICON_AUTH_TOKEN',
  'PANOPTICON_AUDIT_API_KEY',
];

// ─── Semaphore ───────────────────────────────────────────────────────────────

/**
 * Create a counting semaphore with the given maximum concurrent slots.
 *
 * @param maxSlots - Maximum number of concurrent holders.
 * @returns A {@link Semaphore} instance.
 */
export function createSemaphore(maxSlots: number): Semaphore {
  let current = 0;
  const queue: SemaphoreWaiter[] = [];

  return {
    acquire(timeoutMs = 30_000): Promise<void> {
      if (current < maxSlots) {
        current++;
        return Promise.resolve();
      }

      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = queue.findIndex((w) => w.resolve === resolve);
          if (idx !== -1) {
            queue.splice(idx, 1);
          }
          reject(new Error(`Semaphore acquire timed out after ${timeoutMs}ms`));
        }, timeoutMs);

        queue.push({ resolve, reject, timer });
      });
    },

    release(): void {
      const next = queue.shift();
      if (next) {
        clearTimeout(next.timer);
        // Slot transfers directly to the next waiter — current stays the same
        next.resolve();
      } else {
        current--;
      }
    },

    available(): number {
      return maxSlots - current;
    },
  };
}

// ─── CLI Argument Builder ────────────────────────────────────────────────────

/** Directory holding the audit agent prompts shipped with this package. */
export const BUNDLED_AGENTS_DIR: string = join(
  dirname(fileURLToPath(import.meta.url)),
  'agents',
);

/** Agent names are plain file stems; anything else is never resolved to a path. */
const SAFE_AGENT_NAME = /^[A-Za-z0-9_-]+$/;

/**
 * Decide how the subprocess loads the audit system prompt.
 *
 * The prompt bundled with the package is passed with `--system-prompt-file`.
 * Auditors run in safe mode (see {@link AUDIT_ENV}), which disables custom
 * agents, so `--agent <name>` is only a last resort for names with no
 * bundled prompt and will normally fail with a CLI error.
 */
export function resolveAgentArgs(agentName: string): string[] {
  if (!SAFE_AGENT_NAME.test(agentName)) {
    return ['--agent', agentName];
  }
  const bundled = join(BUNDLED_AGENTS_DIR, `${agentName}.md`);
  if (existsSync(bundled)) {
    return ['--system-prompt-file', bundled];
  }
  return ['--agent', agentName];
}

/**
 * Construct the CLI argument array for a `claude` subprocess invocation.
 *
 * Loads the audit system prompt via {@link resolveAgentArgs}, and passes
 * `-p <data>` for the dynamic data payload only.
 *
 * @param request - The audit request descriptor.
 * @returns Array of string arguments for `execFile`.
 */
export function buildCliArgs(request: AuditRequest): string[] {
  const args: string[] = [
    ...resolveAgentArgs(request.agentName),
    '-p',
    request.dataPayload,
    '--output-format',
    'json',
    '--model',
    request.model,
    '--max-turns',
    '1',
    '--tools',
    '',
    '--no-session-persistence',
  ];

  if (request.outputSchema && Object.keys(request.outputSchema).length > 0) {
    args.push('--json-schema', JSON.stringify(request.outputSchema));
  }

  return args;
}

// ─── Output Parser ───────────────────────────────────────────────────────────

/**
 * Extract a JSON object from CLI stdout.
 *
 * The `claude` CLI with `--output-format json` should produce a JSON envelope.
 * This function handles:
 * - Clean JSON strings
 * - JSON with leading/trailing non-JSON text (e.g. warnings on stderr leaking)
 * - Empty or completely non-JSON output (returns `null`)
 *
 * @param stdout - Raw stdout content from the subprocess.
 * @returns Parsed JSON object, or `null` if extraction fails.
 */
export function parseCliOutput(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return null;
  }

  // Fast path: entire string is valid JSON
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    // Fall through to bracket extraction
  }

  // Slow path: find the outermost `{ ... }` block
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    return null;
  }

  try {
    const candidate = trimmed.slice(firstBrace, lastBrace + 1);
    const parsed: unknown = JSON.parse(candidate);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

// ─── Main Executor ───────────────────────────────────────────────────────────

/**
 * Execute a single audit via `claude` CLI subprocess.
 *
 * Lifecycle:
 * 1. Acquire a semaphore slot (wait up to 30 s, reject if unavailable).
 * 2. Spawn `claude -p "<prompt>" --model <model> --output-format json --max-turns 1`
 *    (plus `--json-schema` if `outputSchema` is provided).
 * 3. Capture stdout and stderr.
 * 4. Parse JSON from stdout; extract `structured_output` or parse `result`.
 * 5. Validate the parsed output is a non-null object.
 * 6. On parse failure: retry once with a simplified prompt.
 * 7. Release semaphore slot.
 * 8. Return an {@link AuditResult}.
 *
 * @param request   - The audit request descriptor.
 * @param semaphore - Semaphore instance for concurrency control.
 * @returns The audit result.
 */
export async function executeAudit(
  request: AuditRequest,
  semaphore: Semaphore,
): Promise<AuditResult> {
  // Warn if no projectDir — agent files won't be discoverable
  if (!request.projectDir) {
    slog.warn(`no projectDir for ${request.type} — agent file may not be found`);
  }
  const timeoutMs = request.timeoutMs ?? 30_000;
  const maxRetries = request.maxRetries ?? 1;

  // 1. Acquire semaphore
  await semaphore.acquire(30_000);

  try {
    // 2–7. Run with retry
    return await runWithRetry(request, timeoutMs, maxRetries);
  } finally {
    // Always release
    semaphore.release();
  }
}

// ─── Internal Helpers ────────────────────────────────────────────────────────

/**
 * Run the subprocess with retry-on-parse-failure logic.
 */
async function runWithRetry(
  request: AuditRequest,
  timeoutMs: number,
  maxRetries: number,
): Promise<AuditResult> {
  let retryCount = 0;
  let lastResult: AuditResult | undefined;

  // Initial attempt
  lastResult = await spawnAndParse(request, timeoutMs);

  // Retry on parse failure (not on subprocess crash or timeout)
  while (!lastResult.success && retryCount < maxRetries && isRetryableParseFailure(lastResult)) {
    retryCount++;
    const retryRequest: AuditRequest = {
      ...request,
      dataPayload: buildRetryPrompt(request),
    };
    lastResult = await spawnAndParse(retryRequest, timeoutMs);
  }

  return {
    ...lastResult,
    retryCount,
  };
}

/**
 * Determine whether a failed result is a parse failure worth retrying.
 */
function isRetryableParseFailure(result: AuditResult): boolean {
  if (result.success) return false;
  const err = result.error ?? '';
  // Retry when the auditor gave no usable output (unparseable, or its one
  // turn ended without one: error_max_turns), not on crashes or timeouts.
  return (
    err.includes('Failed to parse') ||
    err.includes('Non-structured response') ||
    err.includes('not a JSON object') ||
    err.includes('(error_max_turns)')
  );
}

/**
 * Build a simplified retry prompt that asks for raw JSON only.
 */
function buildRetryPrompt(request: AuditRequest): string {
  return (
    'Return ONLY valid JSON matching this schema: ' +
    JSON.stringify(request.outputSchema) +
    '\n\nOriginal request:\n' +
    request.dataPayload
  );
}

/**
 * Spawn a single `claude` CLI subprocess and parse its output.
 */
function spawnAndParse(request: AuditRequest, timeoutMs: number): Promise<AuditResult> {
  const start = Date.now();
  const args = buildCliArgs(request);
  slog.info(`spawn ${request.type} model=${request.model} timeout=${timeoutMs}ms`);

  const env: Record<string, string | undefined> = { ...process.env, ...AUDIT_ENV };

  // Strip sensitive Panopticon variables from the subprocess environment.
  // The auditor does not need auth tokens, ports, or API keys.
  for (const key of SENSITIVE_ENV_KEYS) {
    delete env[key];
  }

  return new Promise<AuditResult>((settle) => {
    // Every exit path goes through here so each spawn is cost-logged once.
    const resolve = (
      result: AuditResult,
      outcome: InferenceOutcome,
      modelUsage?: Record<string, { costUSD?: number }>,
    ): void => {
      logInference(request, outcome, result.durationMs, result.costUsd, modelUsage);
      settle(result);
    };

    execFile(
      'claude',
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024, // 10 MB
        env,
        cwd: request.projectDir ?? '/tmp',
      },
      (error: ExecFileException | null, stdout: string, stderr: string) => {
        const durationMs = Date.now() - start;

        // Subprocess crash / timeout / signal
        if (error) {
          // Timeout detection: killed flag or SIGTERM
          if (error.killed || error.signal === 'SIGTERM') {
            slog.warn(`${request.type} timed out after ${durationMs}ms`);
            resolve({
              success: false,
              rawOutput: stdout || undefined,
              error: `Audit subprocess timed out after ${timeoutMs}ms`,
              durationMs,
              model: request.model,
              retryCount: 0,
            }, 'timeout');
            return;
          }

          // Non-zero exit with no stdout → crash
          if (!stdout || stdout.trim().length === 0) {
            slog.error(`${request.type} crashed code=${String(error.code ?? '?')} ${durationMs}ms`);
            resolve({
              success: false,
              rawOutput: undefined,
              error: `Subprocess exited with code ${String(error.code ?? 'unknown')}: ${stderr.slice(0, 500)}`,
              durationMs,
              model: request.model,
              retryCount: 0,
            }, 'crash');
            return;
          }
          // Non-zero exit but stdout present: fall through to parse
        }

        // Parse CLI JSON envelope
        const envelope = parseCliOutput(stdout);
        if (!envelope) {
          resolve({
            success: false,
            rawOutput: stdout.slice(0, 2000),
            error: 'Failed to parse CLI JSON envelope from stdout',
            durationMs,
            model: request.model,
            retryCount: 0,
          }, 'unparseable');
          return;
        }

        const typed = envelope as CliJsonEnvelope;
        const costUsd = typed.total_cost_usd ?? undefined;

        // CLI-level error (e.g. max_turns, budget, auth)
        if (typed.is_error) {
          resolve({
            success: false,
            rawOutput: stdout.slice(0, 2000),
            error: `CLI error (${typed.subtype ?? 'unknown'}): ${String(typed.result ?? 'no details')}`,
            durationMs,
            costUsd,
            model: request.model,
            retryCount: 0,
          }, 'cli_error', typed.modelUsage);
          return;
        }

        // Extract structured output (preferred) or parse from result text
        let output: Record<string, unknown> | null = null;

        if (
          typed.structured_output &&
          typeof typed.structured_output === 'object' &&
          !Array.isArray(typed.structured_output)
        ) {
          output = typed.structured_output as Record<string, unknown>;
        } else if (typeof typed.result === 'string') {
          output = parseCliOutput(typed.result);
        }

        if (!output) {
          resolve({
            success: false,
            rawOutput: stdout.slice(0, 2000),
            error: 'Non-structured response: output is not a JSON object',
            durationMs,
            costUsd,
            model: request.model,
            retryCount: 0,
          }, 'non_structured', typed.modelUsage);
          return;
        }

        // Success (cost is logged by resolve → logInference)
        resolve({
          success: true,
          output,
          rawOutput: stdout.slice(0, 2000),
          durationMs,
          costUsd,
          model: request.model,
          retryCount: 0,
        }, 'ok', typed.modelUsage);
      },
    );
  });
}
