/**
 * Tests for the CLI Subprocess Lifecycle Manager (Auditor Bridge).
 *
 * Covers:
 * - Semaphore: acquire/release, max slots enforcement, timeout rejection
 * - buildCliArgs: correct flags for each model, schema serialization
 * - parseCliOutput: valid JSON, JSON with prefix text, invalid JSON, empty
 * - executeAudit with mocked child_process.execFile:
 *   - Successful audit with valid JSON output
 *   - Parse failure → retry → success on retry
 *   - Timeout → error result
 *   - Subprocess crash → error result
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ExecFileException } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DAEMON_LOG_FILE } from '../src/config.js';
import { logToFile } from '../src/logger.js';

// ─── Mock Setup ──────────────────────────────────────────────────────────────

// We mock `node:child_process` so no real subprocess is spawned.
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));

// Import after mock registration
import { execFile } from 'node:child_process';
import {
  createSemaphore,
  buildCliArgs,
  resolveAgentArgs,
  BUNDLED_AGENTS_DIR,
  parseCliOutput,
  executeAudit,
  SENSITIVE_ENV_KEYS,
  type AuditRequest,
  type Semaphore,
} from '../src/audit/bridge.js';

// ─── Helpers ─────────────────────────────────────────────────────────────────

const mockedExecFile = vi.mocked(execFile);

/** Build a minimal valid AuditRequest for testing. */
function makeRequest(overrides: Partial<AuditRequest> = {}): AuditRequest {
  return {
    id: 'test-audit-001',
    type: 'blind_eval',
    model: 'sonnet',
    agentName: 'panopticon-blind-eval',
    dataPayload: 'Evaluate this output against the specification.',
    outputSchema: {
      type: 'object',
      properties: {
        score: { type: 'number' },
        verdict: { type: 'string' },
      },
      required: ['score', 'verdict'],
    },
    ...overrides,
  };
}

/** Build a CLI JSON envelope string (what `claude -p --output-format json` returns). */
function makeEnvelope(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: '',
    total_cost_usd: 0.004,
    duration_ms: 1200,
    modelUsage: { 'claude-sonnet-4-5': { costUSD: 0.004 } },
    ...overrides,
  });
}

/**
 * Set up the mock to call back with the given stdout/stderr/error.
 * The mock will invoke the callback argument (last arg to execFile).
 */
function mockExecFileOnce(
  stdout: string,
  stderr = '',
  error: ExecFileException | null = null,
): void {
  mockedExecFile.mockImplementationOnce(
    ((_cmd: unknown, _args: unknown, _opts: unknown, cb: unknown) => {
      const callback = cb as (
        err: ExecFileException | null,
        stdout: string,
        stderr: string,
      ) => void;
      // Simulate async
      setImmediate(() => callback(error, stdout, stderr));
    }) as typeof execFile,
  );
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('createSemaphore', () => {
  it('should allow acquiring up to maxSlots immediately', async () => {
    const sem = createSemaphore(2);
    expect(sem.available()).toBe(2);

    await sem.acquire();
    expect(sem.available()).toBe(1);

    await sem.acquire();
    expect(sem.available()).toBe(0);
  });

  it('should release slots correctly', async () => {
    const sem = createSemaphore(1);
    await sem.acquire();
    expect(sem.available()).toBe(0);

    sem.release();
    expect(sem.available()).toBe(1);
  });

  it('should queue waiters when all slots are taken', async () => {
    const sem = createSemaphore(1);
    await sem.acquire();

    // Second acquire should block
    let acquired = false;
    const pending = sem.acquire(5000).then(() => {
      acquired = true;
    });

    // Not yet acquired
    expect(acquired).toBe(false);

    // Release → second acquirer should resolve
    sem.release();
    await pending;
    expect(acquired).toBe(true);
  });

  it('should reject with timeout when no slot becomes available', async () => {
    const sem = createSemaphore(1);
    await sem.acquire();

    await expect(sem.acquire(50)).rejects.toThrow('Semaphore acquire timed out');
  });

  it('should process queued waiters in FIFO order', async () => {
    const sem = createSemaphore(1);
    await sem.acquire();

    const order: number[] = [];
    const p1 = sem.acquire(5000).then(() => order.push(1));
    const p2 = sem.acquire(5000).then(() => order.push(2));

    sem.release(); // releases to p1
    await p1;

    sem.release(); // releases to p2
    await p2;

    expect(order).toEqual([1, 2]);
  });

  it('should handle release-after-timeout correctly', async () => {
    const sem = createSemaphore(1);
    await sem.acquire();

    // This will timeout
    await expect(sem.acquire(10)).rejects.toThrow('timed out');

    // Release original — should go back to 1 available, not negative
    sem.release();
    expect(sem.available()).toBe(1);
  });
});

describe('resolveAgentArgs', () => {
  it('uses the bundled prompt file when the project has no agent file', () => {
    const args = resolveAgentArgs('panopticon-blind-eval');
    expect(args[0]).toBe('--system-prompt-file');
    expect(existsSync(args[1]!)).toBe(true);
  });

  it('every bundled agent is resolvable', () => {
    for (const name of [
      'panopticon-auto-eval', 'panopticon-behavioral-scan', 'panopticon-blind-eval',
      'panopticon-invariant-drift', 'panopticon-lazy-audit', 'panopticon-report-investigation',
      'panopticon-self-eval-verify', 'panopticon-violation-detect',
    ]) {
      expect(resolveAgentArgs(name)[0]).toBe('--system-prompt-file');
    }
  });

  it('falls back to --agent for unknown or unsafe names', () => {
    expect(resolveAgentArgs('custom-auditor')).toEqual(['--agent', 'custom-auditor']);
    expect(resolveAgentArgs('../etc/passwd')).toEqual(['--agent', '../etc/passwd']);
  });
});

describe('buildCliArgs', () => {
  it('should build correct args for sonnet with schema', () => {
    const req = makeRequest({ model: 'sonnet' });
    const args = buildCliArgs(req);

    // No project agent file → bundled prompt via --system-prompt-file
    expect(args).toContain('--system-prompt-file');
    expect(args[args.indexOf('--system-prompt-file') + 1]).toBe(
      join(BUNDLED_AGENTS_DIR, `${req.agentName}.md`),
    );
    expect(args).toContain('-p');
    expect(args).toContain(req.dataPayload);
    expect(args).toContain('--output-format');
    expect(args).toContain('json');
    expect(args).toContain('--model');
    expect(args).toContain('sonnet');
    expect(args).toContain('--max-turns');
    expect(args).toContain('1');
    // --no-input removed: flag does not exist in current Claude Code CLI
    expect(args).toContain('--json-schema');
  });

  it('should build correct args for haiku', () => {
    const req = makeRequest({ model: 'haiku' });
    const args = buildCliArgs(req);
    expect(args).toContain('haiku');
  });

  it('should build correct args for opus', () => {
    const req = makeRequest({ model: 'opus' });
    const args = buildCliArgs(req);
    expect(args).toContain('opus');
  });

  it('should serialize outputSchema as JSON string', () => {
    const schema = { type: 'object', properties: { x: { type: 'number' } } };
    const req = makeRequest({ outputSchema: schema });
    const args = buildCliArgs(req);

    const schemaIdx = args.indexOf('--json-schema');
    expect(schemaIdx).toBeGreaterThan(-1);
    const serialized = args[schemaIdx + 1];
    expect(serialized).toBeDefined();
    expect(JSON.parse(serialized!)).toEqual(schema);
  });

  it('should include --tools "" to disable auditor tool access', () => {
    const req = makeRequest();
    const args = buildCliArgs(req);
    const toolsIdx = args.indexOf('--tools');
    expect(toolsIdx).toBeGreaterThan(-1);
    expect(args[toolsIdx + 1]).toBe('');
  });

  it('should omit --json-schema when outputSchema is empty object', () => {
    const req = makeRequest({ outputSchema: {} });
    const args = buildCliArgs(req);
    expect(args).not.toContain('--json-schema');
  });

  it('should include data payload text verbatim', () => {
    const dataPayload = 'Evaluate:\n"Hello world" with special chars <>&';
    const req = makeRequest({ dataPayload });
    const args = buildCliArgs(req);
    expect(args).toContain(dataPayload);
  });
});

describe('parseCliOutput', () => {
  it('should parse valid JSON object', () => {
    const json = JSON.stringify({ score: 85, verdict: 'PASS' });
    const result = parseCliOutput(json);
    expect(result).toEqual({ score: 85, verdict: 'PASS' });
  });

  it('should parse JSON with leading whitespace', () => {
    const result = parseCliOutput('  \n  {"score": 42}');
    expect(result).toEqual({ score: 42 });
  });

  it('should extract JSON from prefix text', () => {
    const result = parseCliOutput('Some warning text\n{"score": 42, "ok": true}');
    expect(result).toEqual({ score: 42, ok: true });
  });

  it('should extract JSON from surrounding text', () => {
    const result = parseCliOutput('prefix\n{"data": 1}\ntrailer text');
    expect(result).toEqual({ data: 1 });
  });

  it('should return null for empty string', () => {
    expect(parseCliOutput('')).toBeNull();
  });

  it('should return null for whitespace-only', () => {
    expect(parseCliOutput('   \n  ')).toBeNull();
  });

  it('should return null for non-JSON text', () => {
    expect(parseCliOutput('This is just plain text with no JSON')).toBeNull();
  });

  it('should return null for JSON array (not object)', () => {
    expect(parseCliOutput('[1, 2, 3]')).toBeNull();
  });

  it('should return null for JSON primitive', () => {
    expect(parseCliOutput('"just a string"')).toBeNull();
  });

  it('should handle nested braces correctly', () => {
    const nested = JSON.stringify({ a: { b: { c: 1 } }, d: 2 });
    const result = parseCliOutput('warn: ' + nested + ' done');
    expect(result).toEqual({ a: { b: { c: 1 } }, d: 2 });
  });
});

describe('executeAudit', () => {
  let sem: Semaphore;

  beforeEach(() => {
    sem = createSemaphore(3);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should return successful result with valid structured_output', async () => {
    const structured = { score: 0.9, verdict: 'PASS' };
    const envelope = makeEnvelope({
      structured_output: structured,
      total_cost_usd: 0.005,
    });
    mockExecFileOnce(envelope);

    const req = makeRequest();
    const result = await executeAudit(req, sem);

    expect(result.success).toBe(true);
    expect(result.output).toEqual(structured);
    expect(result.costUsd).toBe(0.005);
    expect(result.model).toBe('sonnet');
    expect(result.retryCount).toBe(0);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('should fall back to parsing result text when structured_output is absent', async () => {
    const envelope = makeEnvelope({
      result: '{"score": 0.75, "verdict": "PARTIAL"}',
    });
    mockExecFileOnce(envelope);

    const req = makeRequest();
    const result = await executeAudit(req, sem);

    expect(result.success).toBe(true);
    expect(result.output).toEqual({ score: 0.75, verdict: 'PARTIAL' });
  });

  it('should retry on parse failure and succeed on retry', async () => {
    // First call: non-structured response
    const badEnvelope = makeEnvelope({
      result: 'I cannot produce JSON right now.',
    });
    mockExecFileOnce(badEnvelope);

    // Retry call: succeeds
    const goodEnvelope = makeEnvelope({
      structured_output: { score: 0.5, verdict: 'FAIL' },
    });
    mockExecFileOnce(goodEnvelope);

    const req = makeRequest({ maxRetries: 1 });
    const result = await executeAudit(req, sem);

    expect(result.success).toBe(true);
    expect(result.output).toEqual({ score: 0.5, verdict: 'FAIL' });
    expect(result.retryCount).toBe(1);
    // execFile should have been called twice
    expect(mockedExecFile).toHaveBeenCalledTimes(2);
  });

  it('should return error on timeout (killed subprocess)', async () => {
    const error = new Error('Process timed out') as ExecFileException;
    error.killed = true;
    error.signal = 'SIGTERM';
    mockExecFileOnce('', '', error);

    const req = makeRequest({ timeoutMs: 100 });
    const result = await executeAudit(req, sem);

    expect(result.success).toBe(false);
    expect(result.error).toContain('timed out');
    expect(result.retryCount).toBe(0);
  });

  it('should return error on subprocess crash (non-zero exit, no stdout)', async () => {
    const error = new Error('spawn ENOENT') as ExecFileException;
    error.code = 'ENOENT';
    mockExecFileOnce('', 'claude: command not found', error);

    const req = makeRequest();
    const result = await executeAudit(req, sem);

    expect(result.success).toBe(false);
    expect(result.error).toContain('ENOENT');
    expect(result.retryCount).toBe(0);
  });

  it('should return error when CLI reports is_error', async () => {
    const envelope = makeEnvelope({
      is_error: true,
      subtype: 'error_budget',
      result: 'Budget exceeded',
    });
    mockExecFileOnce(envelope);

    const req = makeRequest();
    const result = await executeAudit(req, sem);

    expect(result.success).toBe(false);
    expect(result.error).toContain('error_budget');
    expect(result.error).toContain('Budget exceeded');
  });

  it('should release semaphore slot even on failure', async () => {
    const error = new Error('crash') as ExecFileException;
    error.killed = true;
    error.signal = 'SIGTERM';
    mockExecFileOnce('', '', error);

    const req = makeRequest();
    expect(sem.available()).toBe(3);

    await executeAudit(req, sem);

    // Slot should be released
    expect(sem.available()).toBe(3);
  });

  it('should reject if semaphore cannot be acquired in time', async () => {
    // The semaphore's acquire timeout is tested directly here
    // (executeAudit passes 30s to acquire, which is too slow for a unit test).
    // Instead we verify the semaphore rejection propagates correctly.
    const tightSem = createSemaphore(1);
    await tightSem.acquire();

    // Direct semaphore test with short timeout
    await expect(tightSem.acquire(50)).rejects.toThrow('Semaphore acquire timed out');

    // Clean up
    tightSem.release();
  });

  it('should not retry on non-retryable errors (timeout)', async () => {
    const error = new Error('timeout') as ExecFileException;
    error.killed = true;
    error.signal = 'SIGTERM';
    mockExecFileOnce('', '', error);

    const req = makeRequest({ maxRetries: 3 });
    const result = await executeAudit(req, sem);

    expect(result.success).toBe(false);
    expect(result.retryCount).toBe(0);
    expect(mockedExecFile).toHaveBeenCalledTimes(1); // No retries
  });

  it('should pass AUDIT_ENV variables to subprocess', async () => {
    const envelope = makeEnvelope({ structured_output: { ok: true } });
    mockExecFileOnce(envelope);

    const req = makeRequest();
    await executeAudit(req, sem);

    const callArgs = mockedExecFile.mock.calls[0];
    // Third argument is options
    const opts = callArgs?.[2] as { env?: Record<string, string | undefined> } | undefined;
    expect(opts?.env?.['CLAUDE_CODE_SAFE_MODE']).toBe('1');
    expect(opts?.env?.['CLAUDE_CODE_SIMPLE']).toBeUndefined();
    expect(opts?.env?.['DISABLE_TELEMETRY']).toBe('true');
  });

  it('should set cwd to /tmp', async () => {
    const envelope = makeEnvelope({ structured_output: { ok: true } });
    mockExecFileOnce(envelope);

    const req = makeRequest();
    await executeAudit(req, sem);

    const callArgs = mockedExecFile.mock.calls[0];
    const opts = callArgs?.[2] as { cwd?: string } | undefined;
    expect(opts?.cwd).toBe('/tmp');
  });

  it('should handle non-zero exit code with stdout present (fallback parse)', async () => {
    const envelope = makeEnvelope({
      structured_output: { score: 0.3, verdict: 'FAIL' },
    });
    const error = new Error('exit code 1') as ExecFileException;
    error.code = 1 as unknown as string;
    mockExecFileOnce(envelope, 'some warning', error);

    const req = makeRequest();
    const result = await executeAudit(req, sem);

    // Should still succeed because stdout has parseable JSON
    expect(result.success).toBe(true);
    expect(result.output).toEqual({ score: 0.3, verdict: 'FAIL' });
  });

  // ── Sensitive env variable filtering ─────────────────────

  it('should NOT pass PANOPTICON_TOKEN to subprocess', async () => {
    // Set the env var so it would be inherited if not filtered
    const originalToken = process.env['PANOPTICON_TOKEN'];
    process.env['PANOPTICON_TOKEN'] = 'super-secret-test-token';

    try {
      const envelope = makeEnvelope({ structured_output: { ok: true } });
      mockExecFileOnce(envelope);

      const req = makeRequest();
      await executeAudit(req, sem);

      const callArgs = mockedExecFile.mock.calls[0];
      const opts = callArgs?.[2] as { env?: Record<string, string | undefined> } | undefined;

      // PANOPTICON_TOKEN should be absent from the subprocess env
      expect(opts?.env?.['PANOPTICON_TOKEN']).toBeUndefined();
    } finally {
      // Restore
      if (originalToken === undefined) {
        delete process.env['PANOPTICON_TOKEN'];
      } else {
        process.env['PANOPTICON_TOKEN'] = originalToken;
      }
    }
  });

  it('should NOT pass PANOPTICON_PORT to subprocess', async () => {
    const originalPort = process.env['PANOPTICON_PORT'];
    process.env['PANOPTICON_PORT'] = '8419';

    try {
      const envelope = makeEnvelope({ structured_output: { ok: true } });
      mockExecFileOnce(envelope);

      const req = makeRequest();
      await executeAudit(req, sem);

      const callArgs = mockedExecFile.mock.calls[0];
      const opts = callArgs?.[2] as { env?: Record<string, string | undefined> } | undefined;

      expect(opts?.env?.['PANOPTICON_PORT']).toBeUndefined();
    } finally {
      if (originalPort === undefined) {
        delete process.env['PANOPTICON_PORT'];
      } else {
        process.env['PANOPTICON_PORT'] = originalPort;
      }
    }
  });

  it('should NOT pass PANOPTICON_AUTH_TOKEN to subprocess', async () => {
    const original = process.env['PANOPTICON_AUTH_TOKEN'];
    process.env['PANOPTICON_AUTH_TOKEN'] = 'another-secret';

    try {
      const envelope = makeEnvelope({ structured_output: { ok: true } });
      mockExecFileOnce(envelope);

      const req = makeRequest();
      await executeAudit(req, sem);

      const callArgs = mockedExecFile.mock.calls[0];
      const opts = callArgs?.[2] as { env?: Record<string, string | undefined> } | undefined;

      expect(opts?.env?.['PANOPTICON_AUTH_TOKEN']).toBeUndefined();
    } finally {
      if (original === undefined) {
        delete process.env['PANOPTICON_AUTH_TOKEN'];
      } else {
        process.env['PANOPTICON_AUTH_TOKEN'] = original;
      }
    }
  });

  it('should still pass AUDIT_ENV variables after filtering', async () => {
    process.env['PANOPTICON_TOKEN'] = 'leaked-if-present';

    try {
      const envelope = makeEnvelope({ structured_output: { ok: true } });
      mockExecFileOnce(envelope);

      const req = makeRequest();
      await executeAudit(req, sem);

      const callArgs = mockedExecFile.mock.calls[0];
      const opts = callArgs?.[2] as { env?: Record<string, string | undefined> } | undefined;

      // AUDIT_ENV should still be present
      expect(opts?.env?.['CLAUDE_CODE_SAFE_MODE']).toBe('1');
      expect(opts?.env?.['DISABLE_TELEMETRY']).toBe('true');
      // PANOPTICON_TOKEN should be gone
      expect(opts?.env?.['PANOPTICON_TOKEN']).toBeUndefined();
    } finally {
      delete process.env['PANOPTICON_TOKEN'];
    }
  });

  it('SENSITIVE_ENV_KEYS includes all expected keys', () => {
    expect(SENSITIVE_ENV_KEYS).toContain('PANOPTICON_TOKEN');
    expect(SENSITIVE_ENV_KEYS).toContain('PANOPTICON_PORT');
    expect(SENSITIVE_ENV_KEYS).toContain('PANOPTICON_AUTH_TOKEN');
    expect(SENSITIVE_ENV_KEYS).toContain('PANOPTICON_AUDIT_API_KEY');
  });
});

// ─── Inference cost logging ──────────────────────────────────────────────────
// DAEMON_LOG_FILE resolves inside the sandboxed HOME (tests/setup/isolate-home.ts).

describe('inference cost logging', () => {
  let sem: Semaphore;

  /** Inference records appended to the daemon log during this test. */
  function inferenceLines(): string[] {
    if (!existsSync(DAEMON_LOG_FILE)) return [];
    return readFileSync(DAEMON_LOG_FILE, 'utf-8')
      .split('\n')
      .filter((l) => l.includes(' inference '));
  }

  beforeEach(() => {
    sem = createSemaphore(3);
    vi.clearAllMocks();
    rmSync(DAEMON_LOG_FILE, { force: true });
    // As the MCP server does at start: its log lines go to daemon.log.
    logToFile(DAEMON_LOG_FILE);
  });

  it('appends one record with cost, session and per-model breakdown on success', async () => {
    mockExecFileOnce(makeEnvelope({
      structured_output: { score: 1, verdict: 'PASS' },
      total_cost_usd: 0.0123,
      modelUsage: { 'claude-sonnet-4-5': { costUSD: 0.0123 } },
    }));

    await executeAudit(makeRequest({ sessionId: 'sess-42' }), sem);

    const lines = inferenceLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('[audit:bridge]');
    expect(lines[0]).toContain('audit=test-audit-001');
    expect(lines[0]).toContain('session=sess-42');
    expect(lines[0]).toContain('agent=panopticon-blind-eval');
    expect(lines[0]).toContain('model=sonnet');
    expect(lines[0]).toContain('outcome=ok');
    expect(lines[0]).toContain('cost=$0.012300');
    expect(lines[0]).toContain('models=claude-sonnet-4-5:$0.012300');
  });

  it('logs every attempt when a parse failure is retried', async () => {
    mockExecFileOnce(makeEnvelope({ result: 'not json', total_cost_usd: 0.002 }));
    mockExecFileOnce(makeEnvelope({ structured_output: { score: 0 }, total_cost_usd: 0.003 }));

    await executeAudit(makeRequest({ maxRetries: 1 }), sem);

    const lines = inferenceLines();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('outcome=non_structured');
    expect(lines[0]).toContain('cost=$0.002000');
    expect(lines[1]).toContain('outcome=ok');
    expect(lines[1]).toContain('cost=$0.003000');
  });

  it('logs the billed cost of a CLI-reported error', async () => {
    mockExecFileOnce(makeEnvelope({ is_error: true, subtype: 'error_max_turns', total_cost_usd: 0.04 }));

    await executeAudit(makeRequest({ maxRetries: 0 }), sem);

    const lines = inferenceLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('outcome=cli_error');
    expect(lines[0]).toContain('cost=$0.040000');
  });

  it('retries when the auditor turn ended without output (error_max_turns)', async () => {
    mockExecFileOnce(makeEnvelope({ is_error: true, subtype: 'error_max_turns' }));
    mockExecFileOnce(makeEnvelope({ structured_output: { score: 1, verdict: 'PASS' } }));

    const result = await executeAudit(makeRequest({ maxRetries: 1 }), sem);

    expect(result.success).toBe(true);
    expect(result.output).toEqual({ score: 1, verdict: 'PASS' });
    expect(result.retryCount).toBe(1);
    expect(mockedExecFile).toHaveBeenCalledTimes(2);
  });

  it('does not retry other CLI-reported errors', async () => {
    mockExecFileOnce(makeEnvelope({ is_error: true, subtype: 'error_budget', result: 'Budget exceeded' }));

    const result = await executeAudit(makeRequest({ maxRetries: 1 }), sem);

    expect(result.success).toBe(false);
    expect(result.retryCount).toBe(0);
    expect(mockedExecFile).toHaveBeenCalledTimes(1);
  });

  it('logs cost=unknown when the subprocess times out', async () => {
    const error = new Error('Process timed out') as ExecFileException;
    error.killed = true;
    error.signal = 'SIGTERM';
    mockExecFileOnce('', '', error);

    await executeAudit(makeRequest(), sem);

    const lines = inferenceLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('outcome=timeout');
    expect(lines[0]).toContain('cost=unknown');
    expect(lines[0]).toContain('session=-');
  });
});
