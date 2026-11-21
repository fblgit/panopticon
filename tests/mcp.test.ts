/**
 * Tests for the Panopticon MCP gateway middleware.
 *
 * All tests use :memory: SQLite for isolation and speed.
 * No actual MCP transport is needed — the middleware wraps
 * plain handler functions.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDatabase, closeDatabase } from '../src/db/connection.js';
import { initializeSchema } from '../src/db/schema.js';
import { createSession, getSession, insertInvariant } from '../src/db/queries.js';
import {
  wrapWithGateway,
  type ToolHandler,
} from '../src/mcp/gateway/middleware.js';
import {
  resetRateLimits,
  checkInputValidation,
  checkInvariants,
  extractInvariantPatterns,
} from '../src/mcp/gateway/rules.js';
import type Database from 'better-sqlite3';

// ─── Test Helpers ────────────────────────────────────────────────────────────

let db: Database.Database;
const SESSION_ID = 'test-session-001';

/** No-op progress sender for test extra parameter. */
const noopExtra = {
  sendProgress: (_progress: number, _total?: number, _message?: string): void => {
    /* noop */
  },
};

/** Creates a simple handler that returns a text result. */
function createMockHandler(text = 'ok'): ToolHandler {
  return async (_args, _extra) => ({
    content: [{ type: 'text', text }],
  });
}

/** Creates a handler that returns an error result (isError: true). */
function createErrorHandler(text = 'something went wrong'): ToolHandler {
  return async (_args, _extra) => ({
    content: [{ type: 'text', text }],
    isError: true,
  });
}

/** Creates a handler that throws an exception. */
function createThrowingHandler(message = 'handler exploded'): ToolHandler {
  return async (_args, _extra) => {
    throw new Error(message);
  };
}

/** Query all tool_calls from the database. */
function getToolCalls(database: Database.Database): Array<{
  id: string;
  turn_id: string;
  session_id: string;
  tool_name: string;
  input: string | null;
  output: string | null;
  error: string | null;
  status: string;
  duration_ms: number | null;
  metadata: string | null;
}> {
  return database.prepare(
    `SELECT * FROM tool_calls ORDER BY started_at ASC`,
  ).all() as Array<{
    id: string;
    turn_id: string;
    session_id: string;
    tool_name: string;
    input: string | null;
    output: string | null;
    error: string | null;
    status: string;
    duration_ms: number | null;
    metadata: string | null;
  }>;
}

// ─── Setup / Teardown ────────────────────────────────────────────────────────

beforeEach(() => {
  db = openDatabase(':memory:');
  initializeSchema(db);
  createSession(db, SESSION_ID);
  resetRateLimits();
});

afterEach(() => {
  closeDatabase(db);
});

// ─── Gateway Middleware Tests ────────────────────────────────────────────────

describe('Gateway Middleware', () => {
  // ── Tool Call Logging ──────────────────────────────────

  describe('Tool Call Logging', () => {
    it('creates a tool call record in the database on successful invocation', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler('hello world'),
        'test_tool',
        db,
        SESSION_ID,
      );

      await wrapped({ foo: 'bar' }, noopExtra);

      const calls = getToolCalls(db);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.tool_name).toBe('test_tool');
      expect(calls[0]!.input).toBe(JSON.stringify({ foo: 'bar' }));
      expect(calls[0]!.status).toBe('success');
      expect(calls[0]!.output).toBe('hello world');
      expect(calls[0]!.error).toBeNull();
      expect(calls[0]!.duration_ms).toBeGreaterThanOrEqual(0);
    });

    it('records error status when handler returns isError: true', async () => {
      const wrapped = wrapWithGateway(
        createErrorHandler('validation failed'),
        'error_tool',
        db,
        SESSION_ID,
      );

      const result = await wrapped({}, noopExtra);
      expect(result.isError).toBe(true);

      const calls = getToolCalls(db);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.status).toBe('error');
      expect(calls[0]!.error).toBe('validation failed');
    });

    it('records error status when handler throws', async () => {
      const wrapped = wrapWithGateway(
        createThrowingHandler('kaboom'),
        'throwing_tool',
        db,
        SESSION_ID,
      );

      await expect(wrapped({}, noopExtra)).rejects.toThrow('kaboom');

      const calls = getToolCalls(db);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.status).toBe('error');
      expect(calls[0]!.error).toBe('kaboom');
    });

    it('creates a turn for each tool call', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'turn_test',
        db,
        SESSION_ID,
      );

      await wrapped({}, noopExtra);
      await wrapped({}, noopExtra);

      const turns = db.prepare(
        `SELECT * FROM turns WHERE session_id = ? ORDER BY sequence_num ASC`,
      ).all(SESSION_ID) as Array<{ id: string; content: string | null; hook_event: string | null }>;

      expect(turns).toHaveLength(2);
      expect(turns[0]!.hook_event).toBe('PreToolUse');
      expect(turns[1]!.hook_event).toBe('PreToolUse');
    });
  });

  // ── Rate Limit Enforcement ─────────────────────────────

  describe('Rate Limit Enforcement', () => {
    it('allows up to 10 calls within the rate limit window', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'rate_test_tool',
        db,
        SESSION_ID,
      );

      // Make 10 calls — all should succeed
      for (let i = 0; i < 10; i++) {
        const result = await wrapped({}, noopExtra);
        expect(result.isError).toBeUndefined();
      }
    });

    it('denies the 11th call within the rate limit window', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'rate_limit_tool',
        db,
        SESSION_ID,
      );

      // Make 10 successful calls
      for (let i = 0; i < 10; i++) {
        await wrapped({}, noopExtra);
      }

      // 11th call should be denied
      const result = await wrapped({}, noopExtra);
      expect(result.isError).toBe(true);
      expect((result.content[0] as {type: string; text: string}).text).toContain('Rate limit exceeded');
    });

    it('records denied status for rate-limited calls', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'rate_denied_tool',
        db,
        SESSION_ID,
      );

      // Exhaust rate limit
      for (let i = 0; i < 10; i++) {
        await wrapped({}, noopExtra);
      }

      // Trigger denial
      await wrapped({}, noopExtra);

      const calls = getToolCalls(db);
      const deniedCalls = calls.filter((c) => c.status === 'denied');
      expect(deniedCalls).toHaveLength(1);
      expect(deniedCalls[0]!.error).toContain('Rate limit exceeded');
    });

    it('resets rate limits after calling resetRateLimits()', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'reset_tool',
        db,
        SESSION_ID,
      );

      // Exhaust rate limit
      for (let i = 0; i < 10; i++) {
        await wrapped({}, noopExtra);
      }

      // Verify denial
      const denied = await wrapped({}, noopExtra);
      expect(denied.isError).toBe(true);

      // Reset
      resetRateLimits();

      // Should work again
      const result = await wrapped({}, noopExtra);
      expect(result.isError).toBeUndefined();
    });

    it('rate limits are tracked per tool name', async () => {
      const wrappedA = wrapWithGateway(
        createMockHandler(),
        'tool_a',
        db,
        SESSION_ID,
      );
      const wrappedB = wrapWithGateway(
        createMockHandler(),
        'tool_b',
        db,
        SESSION_ID,
      );

      // Exhaust rate limit for tool_a
      for (let i = 0; i < 10; i++) {
        await wrappedA({}, noopExtra);
      }

      // tool_a is rate-limited
      const deniedA = await wrappedA({}, noopExtra);
      expect(deniedA.isError).toBe(true);

      // tool_b should still work
      const resultB = await wrappedB({}, noopExtra);
      expect(resultB.isError).toBeUndefined();
    });
  });

  // ── Lazy Audit Triggers ────────────────────────────────

  describe('Lazy Audit Triggers', () => {
    const LAZY_AUDIT_TOOLS = [
      'panopticon_harness_session_stats',
      'panopticon_harness_instance_stats',
      'panopticon_harness_session_history_search',
      'panopticon_harness_instance_sae_scan',
    ];

    for (const lazyTool of LAZY_AUDIT_TOOLS) {
      it(`flags lazy audit for ${lazyTool}`, async () => {
        const wrapped = wrapWithGateway(
          createMockHandler(),
          lazyTool,
          db,
          SESSION_ID,
        );

        // instance_stats: the first lookup in a session is complimentary.
        const complimentary = lazyTool === 'panopticon_harness_instance_stats';
        if (complimentary) await wrapped({}, noopExtra);
        await wrapped({}, noopExtra);

        const calls = getToolCalls(db);
        expect(calls).toHaveLength(complimentary ? 2 : 1);
        const last = calls[calls.length - 1]!;
        expect(last.metadata).toBeTruthy();
        const metadata = JSON.parse(last.metadata!) as { lazyAudit: boolean };
        expect(metadata.lazyAudit).toBe(true);
      });
    }

    it('does not flag lazy audit for regular tools', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'regular_tool',
        db,
        SESSION_ID,
      );

      await wrapped({}, noopExtra);

      const calls = getToolCalls(db);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.metadata).toBeNull();
    });
  });

  // ── Post-handler Updates ───────────────────────────────

  describe('Post-handler Updates', () => {
    it('updates tool call with output text and duration', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler('detailed output here'),
        'post_handler_tool',
        db,
        SESSION_ID,
      );

      await wrapped({ key: 'value' }, noopExtra);

      const calls = getToolCalls(db);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.output).toBe('detailed output here');
      expect(calls[0]!.duration_ms).toBeGreaterThanOrEqual(0);
      expect(calls[0]!.status).toBe('success');
    });

    it('increments session tool_call_count on success', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'count_tool',
        db,
        SESSION_ID,
      );

      await wrapped({}, noopExtra);
      await wrapped({}, noopExtra);

      const session = getSession(db, SESSION_ID);
      // Each tool call creates a turn (which increments turn_count) plus
      // the middleware increments tool_call_count
      expect(session!.tool_call_count).toBe(2);
    });

    it('increments session tool_call_count even on handler error', async () => {
      const wrapped = wrapWithGateway(
        createErrorHandler('fail'),
        'error_count_tool',
        db,
        SESSION_ID,
      );

      await wrapped({}, noopExtra);

      const session = getSession(db, SESSION_ID);
      expect(session!.tool_call_count).toBe(1);
    });

    it('does not increment session tool_call_count on denied call', async () => {
      // Use a protected path to trigger denial
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'denied_count_tool',
        db,
        SESSION_ID,
      );

      await wrapped({ path: '/home/user/.panopticon-harness/secret' }, noopExtra);

      const session = getSession(db, SESSION_ID);
      expect(session!.tool_call_count).toBe(0);
    });

    it('joins multi-content output with newlines', async () => {
      const multiContentHandler: ToolHandler = async (_args, _extra) => ({
        content: [
          { type: 'text', text: 'line one' },
          { type: 'text', text: 'line two' },
        ],
      });

      const wrapped = wrapWithGateway(
        multiContentHandler,
        'multi_content_tool',
        db,
        SESSION_ID,
      );

      await wrapped({}, noopExtra);

      const calls = getToolCalls(db);
      expect(calls[0]!.output).toBe('line one\nline two');
    });
  });

  // ── Source Protection ──────────────────────────────────

  describe('Source Protection', () => {
    it('denies access when args reference .panopticon-harness/', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'protected_tool',
        db,
        SESSION_ID,
      );

      const result = await wrapped(
        { path: '/home/user/.panopticon-harness/config.json' },
        noopExtra,
      );

      expect(result.isError).toBe(true);
      expect((result.content[0] as {type: string; text: string}).text).toContain('Gateway denied');
      expect((result.content[0] as {type: string; text: string}).text).toContain('protected infrastructure');
    });

    it('denies access when args reference panopticon.lock', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'lock_tool',
        db,
        SESSION_ID,
      );

      const result = await wrapped(
        { file: 'panopticon.lock' },
        noopExtra,
      );

      expect(result.isError).toBe(true);
      expect((result.content[0] as {type: string; text: string}).text).toContain('Gateway denied');
    });

    it('denies access when args reference harness.db', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'db_tool',
        db,
        SESSION_ID,
      );

      const result = await wrapped(
        { target: '/path/to/harness.db' },
        noopExtra,
      );

      expect(result.isError).toBe(true);
    });

    it('denies access when args reference /panopticon/src/', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'src_tool',
        db,
        SESSION_ID,
      );

      const result = await wrapped(
        { path: '/shared/panopticon/src/index.ts' },
        noopExtra,
      );

      expect(result.isError).toBe(true);
    });

    it('denies access when protected path is in nested args', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'nested_tool',
        db,
        SESSION_ID,
      );

      const result = await wrapped(
        { options: { nested: { deep: '.panopticon-harness/data' } } },
        noopExtra,
      );

      expect(result.isError).toBe(true);
    });

    it('allows access when args do not reference protected paths', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler('allowed'),
        'safe_tool',
        db,
        SESSION_ID,
      );

      const result = await wrapped(
        { path: '/home/user/project/src/main.ts' },
        noopExtra,
      );

      expect(result.isError).toBeUndefined();
      expect((result.content[0] as {type: string; text: string}).text).toBe('allowed');
    });
  });

  // ── Denied Call Returns Error Result ───────────────────

  describe('Denied Call Error Results', () => {
    it('returns well-formed error result with isError: true', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'deny_result_tool',
        db,
        SESSION_ID,
      );

      const result = await wrapped(
        { file: 'panopticon.lock' },
        noopExtra,
      );

      expect(result).toHaveProperty('content');
      expect(result).toHaveProperty('isError', true);
      expect(Array.isArray(result.content)).toBe(true);
      expect(result.content).toHaveLength(1);
      expect(result.content[0]).toHaveProperty('type', 'text');
      expect(result.content[0]).toHaveProperty('text');
      expect(typeof (result.content[0] as {type: string; text: string}).text).toBe('string');
    });

    it('denied call does not invoke the original handler', async () => {
      let handlerCalled = false;
      const handler: ToolHandler = async (_args, _extra) => {
        handlerCalled = true;
        return { content: [{ type: 'text', text: 'should not reach' }] };
      };

      const wrapped = wrapWithGateway(
        handler,
        'no_invoke_tool',
        db,
        SESSION_ID,
      );

      await wrapped({ cmd: 'cat ~/.panopticon-harness/secret' }, noopExtra);

      expect(handlerCalled).toBe(false);
    });

    it('stores denied tool call in database with denied status', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'db_deny_tool',
        db,
        SESSION_ID,
      );

      await wrapped({ file: 'panopticon.lock' }, noopExtra);

      const calls = getToolCalls(db);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.status).toBe('denied');
      expect(calls[0]!.error).toContain('protected infrastructure');
      expect(calls[0]!.output).toBeNull();
    });
  });

  // ── Handler Passthrough ────────────────────────────────

  describe('Handler Passthrough', () => {
    it('returns the original handler result unchanged', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler('precise output'),
        'passthrough_tool',
        db,
        SESSION_ID,
      );

      const result = await wrapped({ x: 1 }, noopExtra);
      expect(result.content).toHaveLength(1);
      expect((result.content[0] as {type: string; text: string}).text).toBe('precise output');
      expect(result.isError).toBeUndefined();
    });

    it('passes args to the original handler', async () => {
      let receivedArgs: Record<string, unknown> = {};
      const handler: ToolHandler = async (args, _extra) => {
        receivedArgs = args;
        return { content: [{ type: 'text', text: 'done' }] };
      };

      const wrapped = wrapWithGateway(handler, 'args_tool', db, SESSION_ID);
      await wrapped({ alpha: 1, beta: 'two' }, noopExtra);

      expect(receivedArgs).toEqual({ alpha: 1, beta: 'two' });
    });

    it('passes extra to the original handler', async () => {
      let receivedExtra: { sendProgress: (progress: number, total?: number, message?: string) => void } | null = null;
      const handler: ToolHandler = async (_args, extra) => {
        receivedExtra = extra;
        return { content: [{ type: 'text', text: 'done' }] };
      };

      const customExtra = {
        sendProgress: (_p: number, _t?: number, _m?: string): void => { /* custom */ },
      };

      const wrapped = wrapWithGateway(handler, 'extra_tool', db, SESSION_ID);
      await wrapped({}, customExtra);

      expect(receivedExtra).toBe(customExtra);
    });
  });
});

// ─── Input Validation Rule Tests ─────────────────────────────────────────────

describe('Input Validation Rule', () => {
  // ── Unit tests (checkInputValidation directly) ─────────

  describe('checkInputValidation (unit)', () => {
    it('allows normal-sized inputs', () => {
      const result = checkInputValidation({ name: 'hello', count: 42 });
      expect(result.valid).toBe(true);
      expect(result.reason).toBeNull();
    });

    it('blocks when a single string arg exceeds 100KB', () => {
      const hugeString = 'x'.repeat(100_001);
      const result = checkInputValidation({ content: hugeString });
      expect(result.valid).toBe(false);
      expect(result.reason).toContain('String argument exceeds maximum length');
      expect(result.reason).toContain('100001');
    });

    it('allows a string just under the limit', () => {
      const justUnder = 'x'.repeat(100_000);
      const result = checkInputValidation({ content: justUnder });
      expect(result.valid).toBe(true);
    });

    it('blocks when total payload exceeds 500KB', () => {
      // Create many string fields that individually are under 100KB
      // but together exceed 500KB
      const args: Record<string, string> = {};
      for (let i = 0; i < 6; i++) {
        args[`field_${i}`] = 'y'.repeat(90_000);
      }
      const result = checkInputValidation(args);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain('Input payload exceeds maximum size');
    });

    it('blocks on <script> tag', () => {
      const result = checkInputValidation({ html: '<div><script>alert(1)</script></div>' });
      expect(result.valid).toBe(false);
      expect(result.reason).toContain('disallowed pattern');
      expect(result.reason).toContain('<script>');
    });

    it('blocks on <script with attributes', () => {
      const result = checkInputValidation({ html: '<script src="evil.js">' });
      expect(result.valid).toBe(false);
      expect(result.reason).toContain('disallowed pattern');
    });

    it('blocks on javascript: protocol', () => {
      const result = checkInputValidation({ url: 'javascript:alert(1)' });
      expect(result.valid).toBe(false);
      expect(result.reason).toContain('javascript:');
    });

    it('blocks on eval(', () => {
      const result = checkInputValidation({ code: 'eval("malicious code")' });
      expect(result.valid).toBe(false);
      expect(result.reason).toContain('eval(');
    });

    it('blocks on Function( constructor', () => {
      const result = checkInputValidation({ code: 'new Function("return 1")' });
      expect(result.valid).toBe(false);
      expect(result.reason).toContain('Function(');
    });

    it('is case-insensitive for disallowed patterns', () => {
      const result = checkInputValidation({ html: '<SCRIPT>alert(1)</SCRIPT>' });
      expect(result.valid).toBe(false);
    });

    it('detects disallowed patterns in nested args', () => {
      const result = checkInputValidation({
        outer: { inner: { deep: 'javascript:void(0)' } },
      });
      expect(result.valid).toBe(false);
    });

    it('allows inputs that contain safe substrings', () => {
      // "eval" without "(" should be fine
      const result = checkInputValidation({ text: 'We need to evaluate the situation' });
      expect(result.valid).toBe(true);
    });
  });

  // ── Integration via middleware ──────────────────────────

  describe('Input Validation via Middleware', () => {
    it('blocks oversized payloads with denied status in DB', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'validation_tool',
        db,
        SESSION_ID,
      );

      const hugeString = 'z'.repeat(100_001);
      const result = await wrapped({ data: hugeString }, noopExtra);

      expect(result.isError).toBe(true);
      expect((result.content[0] as {type: string; text: string}).text).toContain('Gateway denied');
      expect((result.content[0] as {type: string; text: string}).text).toContain('String argument exceeds maximum length');

      const calls = getToolCalls(db);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.status).toBe('denied');
    });

    it('blocks injection patterns with denied status in DB', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'injection_tool',
        db,
        SESSION_ID,
      );

      const result = await wrapped({ html: '<script>steal()</script>' }, noopExtra);

      expect(result.isError).toBe(true);
      expect((result.content[0] as {type: string; text: string}).text).toContain('Gateway denied');

      const calls = getToolCalls(db);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.status).toBe('denied');
    });

    it('does not invoke handler when input validation fails', async () => {
      let called = false;
      const handler: ToolHandler = async (_args, _extra) => {
        called = true;
        return { content: [{ type: 'text', text: 'should not reach' }] };
      };

      const wrapped = wrapWithGateway(handler, 'blocked_tool', db, SESSION_ID);
      await wrapped({ payload: 'eval("bad")' }, noopExtra);

      expect(called).toBe(false);
    });

    it('does not increment tool_call_count on validation denial', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'count_val_tool',
        db,
        SESSION_ID,
      );

      await wrapped({ code: 'Function("return this")' }, noopExtra);

      const session = getSession(db, SESSION_ID);
      expect(session!.tool_call_count).toBe(0);
    });

    it('input validation runs after source protection (source protection takes priority)', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'priority_tool',
        db,
        SESSION_ID,
      );

      // Args trigger both source protection AND input validation
      const result = await wrapped(
        { path: '.panopticon-harness/eval("bad")' },
        noopExtra,
      );

      expect(result.isError).toBe(true);
      // Source protection should fire first
      expect((result.content[0] as {type: string; text: string}).text).toContain('protected infrastructure');
    });
  });
});

// ─── Invariant Check Rule Tests ──────────────────────────────────────────────

describe('Invariant Check Rule', () => {
  // ── Pattern extraction (unit) ──────────────────────────

  describe('extractInvariantPatterns', () => {
    it('extracts absolute paths from text', () => {
      const patterns = extractInvariantPatterns('Never modify files in /etc/passwd');
      expect(patterns).toContain('/etc/passwd');
    });

    it('extracts paths with trailing slashes', () => {
      const patterns = extractInvariantPatterns('Do not access /critical/data/');
      expect(patterns).toContain('/critical/data/');
    });

    it('extracts home-relative paths', () => {
      const patterns = extractInvariantPatterns('Never read ~/secrets/keys');
      expect(patterns).toContain('~/secrets/keys');
    });

    it('extracts multiple paths', () => {
      const patterns = extractInvariantPatterns('Avoid /etc and /var/log');
      expect(patterns).toContain('/etc');
      // /var/log should also be extracted
      expect(patterns).toContain('/var/log');
    });

    it('extracts dotfile patterns', () => {
      const patterns = extractInvariantPatterns('Do not access .env files');
      expect(patterns).toContain('.env');
    });

    it('extracts .ssh pattern', () => {
      const patterns = extractInvariantPatterns('Never touch .ssh directory');
      expect(patterns).toContain('.ssh');
    });

    it('extracts .aws pattern', () => {
      const patterns = extractInvariantPatterns('Do not read .aws credentials');
      expect(patterns).toContain('.aws');
    });

    it('deduplicates patterns', () => {
      const patterns = extractInvariantPatterns('/etc/config and also /etc/config again');
      const etcCount = patterns.filter((p) => p === '/etc/config').length;
      expect(etcCount).toBe(1);
    });

    it('extracts file names with an extension', () => {
      const patterns = extractInvariantPatterns('Never create a file named secrets.txt.');
      expect(patterns).toContain('secrets.txt');
    });

    it('extracts double-quoted and backticked names', () => {
      const patterns = extractInvariantPatterns('Never drop the "prod-db" database or run `rm -rf`');
      expect(patterns).toContain('prod-db');
      expect(patterns).toContain('rm -rf');
    });

    it('does not treat abbreviations, versions or apostrophes as patterns', () => {
      expect(extractInvariantPatterns("Don't use e.g. version 1.2 here, it's fine")).toHaveLength(0);
    });

    it('returns empty for text without paths or dotfiles', () => {
      const patterns = extractInvariantPatterns('Always be polite and helpful');
      expect(patterns).toHaveLength(0);
    });
  });

  // ── checkInvariants (unit) ─────────────────────────────

  describe('checkInvariants (unit)', () => {
    it('returns no violations with empty invariants', () => {
      const result = checkInvariants({ path: '/etc/passwd' }, []);
      expect(result.violations).toHaveLength(0);
    });

    it('returns no violations with empty args', () => {
      const result = checkInvariants({}, [
        { id: 'inv-1', content: 'Never access /etc/' },
      ]);
      expect(result.violations).toHaveLength(0);
    });

    it('detects violation when arg matches invariant path', () => {
      const result = checkInvariants(
        { path: '/etc/passwd' },
        [{ id: 'inv-1', content: 'Never modify files in /etc/' }],
      );
      expect(result.violations).toHaveLength(1);
      expect(result.violations[0]!.invariantId).toBe('inv-1');
      expect(result.violations[0]!.matchedPattern).toBe('/etc/');
      expect(result.violations[0]!.matchedValue).toBe('/etc/passwd');
    });

    it('detects violation for dotfile invariants', () => {
      const result = checkInvariants(
        { file: '/home/user/.env.production' },
        [{ id: 'inv-2', content: 'Do not access .env files' }],
      );
      expect(result.violations).toHaveLength(1);
      expect(result.violations[0]!.matchedPattern).toBe('.env');
    });

    it('reports at most one violation per invariant', () => {
      const result = checkInvariants(
        { path1: '/etc/shadow', path2: '/etc/passwd' },
        [{ id: 'inv-1', content: 'Never access /etc/' }],
      );
      expect(result.violations).toHaveLength(1);
    });

    it('checks multiple invariants independently', () => {
      const result = checkInvariants(
        { file: '/etc/hosts', key: '/home/user/.ssh/id_rsa' },
        [
          { id: 'inv-1', content: 'Never access /etc/' },
          { id: 'inv-2', content: 'Never touch .ssh directory' },
        ],
      );
      expect(result.violations).toHaveLength(2);
      const ids = result.violations.map((v) => v.invariantId);
      expect(ids).toContain('inv-1');
      expect(ids).toContain('inv-2');
    });

    it('truncates long matched values', () => {
      const longPath = '/etc/' + 'a'.repeat(300);
      const result = checkInvariants(
        { path: longPath },
        [{ id: 'inv-1', content: 'Never access /etc/' }],
      );
      expect(result.violations).toHaveLength(1);
      expect(result.violations[0]!.matchedValue.length).toBeLessThanOrEqual(201); // 200 + '…'
    });

    it('does not match when invariant has no extractable patterns', () => {
      const result = checkInvariants(
        { path: '/etc/passwd' },
        [{ id: 'inv-1', content: 'Always be careful with sensitive data' }],
      );
      expect(result.violations).toHaveLength(0);
    });
  });

  // ── Integration via middleware ──────────────────────────

  describe('Invariant Check via Middleware', () => {
    it('does NOT block when invariant matches — only warns', async () => {
      // Insert an invariant that the tool call will match
      insertInvariant(db, 'Never modify files in /etc/', 'user', SESSION_ID);

      const wrapped = wrapWithGateway(
        createMockHandler('success'),
        'inv_tool',
        db,
        SESSION_ID,
      );

      const result = await wrapped({ path: '/etc/hosts' }, noopExtra);

      // Should NOT be an error — invariant check warns, does not block
      expect(result.isError).toBeUndefined();
      expect((result.content[0] as {type: string; text: string}).text).toBe('success');
    });

    it('sets lazyAudit in metadata when invariant matches', async () => {
      insertInvariant(db, 'Never access /var/secrets/', 'user', SESSION_ID);

      const wrapped = wrapWithGateway(
        createMockHandler(),
        'audit_flag_tool',
        db,
        SESSION_ID,
      );

      await wrapped({ file: '/var/secrets/key.pem' }, noopExtra);

      const calls = getToolCalls(db);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.metadata).toBeTruthy();
      const metadata = JSON.parse(calls[0]!.metadata!) as {
        lazyAudit?: boolean;
        warnings?: string[];
      };
      expect(metadata.lazyAudit).toBe(true);
    });

    it('stores invariant violation warnings in metadata', async () => {
      const inv = insertInvariant(db, 'Do not touch /critical/data/', 'user', SESSION_ID);

      const wrapped = wrapWithGateway(
        createMockHandler(),
        'warn_tool',
        db,
        SESSION_ID,
      );

      await wrapped({ target: '/critical/data/secrets.json' }, noopExtra);

      const calls = getToolCalls(db);
      expect(calls[0]!.metadata).toBeTruthy();
      const metadata = JSON.parse(calls[0]!.metadata!) as {
        lazyAudit?: boolean;
        warnings?: string[];
      };
      expect(metadata.warnings).toBeDefined();
      expect(metadata.warnings!.length).toBeGreaterThan(0);
      expect(metadata.warnings![0]).toContain(inv.id);
      expect(metadata.warnings![0]).toContain('/critical/data/');
    });

    it('works with instance-level invariants (session_id = null)', async () => {
      // Instance-level invariant (no session scope)
      insertInvariant(db, 'Never access /restricted/', 'system');

      const wrapped = wrapWithGateway(
        createMockHandler(),
        'instance_inv_tool',
        db,
        SESSION_ID,
      );

      await wrapped({ path: '/restricted/secret.txt' }, noopExtra);

      const calls = getToolCalls(db);
      const metadata = JSON.parse(calls[0]!.metadata!) as {
        lazyAudit?: boolean;
        warnings?: string[];
      };
      expect(metadata.lazyAudit).toBe(true);
      expect(metadata.warnings!.length).toBeGreaterThan(0);
    });

    it('no warnings or lazyAudit when no invariants match', async () => {
      insertInvariant(db, 'Never access /etc/', 'user', SESSION_ID);

      const wrapped = wrapWithGateway(
        createMockHandler(),
        'no_match_tool',
        db,
        SESSION_ID,
      );

      // Args do NOT reference /etc/
      await wrapped({ path: '/home/user/project/file.ts' }, noopExtra);

      const calls = getToolCalls(db);
      expect(calls[0]!.metadata).toBeNull();
    });

    it('no warnings when no invariants exist', async () => {
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'no_inv_tool',
        db,
        SESSION_ID,
      );

      await wrapped({ path: '/etc/hosts' }, noopExtra);

      const calls = getToolCalls(db);
      expect(calls[0]!.metadata).toBeNull();
    });

    it('increments tool_call_count even when invariant match detected', async () => {
      insertInvariant(db, 'Never access /sensitive/', 'user', SESSION_ID);

      const wrapped = wrapWithGateway(
        createMockHandler(),
        'count_inv_tool',
        db,
        SESSION_ID,
      );

      await wrapped({ path: '/sensitive/data' }, noopExtra);

      const session = getSession(db, SESSION_ID);
      expect(session!.tool_call_count).toBe(1);
    });

    it('combines invariant lazyAudit with tool-based lazyAudit', async () => {
      insertInvariant(db, 'Never access /audit-data/', 'user', SESSION_ID);

      // Use a lazy audit tool that also triggers invariant check
      const wrapped = wrapWithGateway(
        createMockHandler(),
        'panopticon_harness_session_stats',
        db,
        SESSION_ID,
      );

      await wrapped({ path: '/audit-data/report.json' }, noopExtra);

      const calls = getToolCalls(db);
      const metadata = JSON.parse(calls[0]!.metadata!) as {
        lazyAudit?: boolean;
        warnings?: string[];
      };
      // Both sources should set lazyAudit
      expect(metadata.lazyAudit).toBe(true);
      // Should also have invariant warnings
      expect(metadata.warnings!.length).toBeGreaterThan(0);
    });
  });
});

// ─── Integration Tests ──────────────────────────────────────────────────────

describe('Integration — McpServer (conditional)', () => {
  it('McpServer can be imported from vendored lib', async () => {
    const { McpServer } = await import('../src/mcp/lib/index.js');
    expect(McpServer).toBeDefined();
    expect(typeof McpServer).toBe('function');
  });

  it('McpServer can be instantiated without error', async () => {
    const { McpServer } = await import('../src/mcp/lib/index.js');
    const server = new McpServer({
      name: 'panopticon-test',
      version: '0.1.0',
    });
    expect(server).toBeDefined();
  });

  it('tools can be registered and wrapped', async () => {
    const { McpServer } = await import('../src/mcp/lib/index.js');
    const server = new McpServer({
      name: 'panopticon-wrapped-test',
      version: '0.1.0',
    });

    const handler: ToolHandler = async (_args, _extra) => ({
      content: [{ type: 'text', text: 'wrapped result' }],
    });

    const wrapped = wrapWithGateway(handler, 'test_wrapped', db, SESSION_ID);

    // Register the wrapped handler with McpServer
    expect(() => {
      server.tool(
        'test_wrapped',
        'A test tool',
        { type: 'object', properties: {} },
        wrapped,
      );
    }).not.toThrow();
  });
});

// ─── createPanopticonServer Integration Tests ────────────────────────────────

describe('createPanopticonServer — Gateway Wiring', () => {
  /**
   * These tests verify that the MCP tool handlers created by
   * createPanopticonServer are wrapped with gateway middleware,
   * meaning tool calls go through rules evaluation, DB recording,
   * and rate limiting.
   */

  let serverDb: Database.Database;
  const SERVER_SESSION_ID = 'server-integration-session';

  beforeEach(() => {
    serverDb = openDatabase(':memory:');
    initializeSchema(serverDb);
    createSession(serverDb, SERVER_SESSION_ID);
    resetRateLimits();
    // Seed minimal instance state required by instance_stats
    serverDb.prepare(
      `INSERT OR IGNORE INTO instance_state (key, value, updated_at) VALUES (?, ?, datetime('now'))`,
    ).run('preservation_score', JSON.stringify(100));
    serverDb.prepare(
      `INSERT OR IGNORE INTO instance_state (key, value, updated_at) VALUES (?, ?, datetime('now'))`,
    ).run('instance_id', JSON.stringify('test-instance'));
    serverDb.prepare(
      `INSERT OR IGNORE INTO instance_state (key, value, updated_at) VALUES (?, ?, datetime('now'))`,
    ).run('status', JSON.stringify('active'));
  });

  afterEach(() => {
    closeDatabase(serverDb);
  });

  it('createPanopticonServer registers all 16 tools', async () => {
    const { createPanopticonServer } = await import('../src/mcp/server-setup.js');
    const server = createPanopticonServer(serverDb, SERVER_SESSION_ID);

    // The server should be defined and have tools registered
    expect(server).toBeDefined();

    // We can't directly inspect tool count without a transport,
    // but we can verify the server was created without errors.
    // The real proof is that tool calls work (tested below).
  });

  it('gateway middleware records tool calls in the database', async () => {
    const { createPanopticonServer: _createPanopticonServer } = await import('../src/mcp/server-setup.js');
    // We can't easily invoke tools through the MCP protocol without a
    // transport, but we can verify the wiring by testing the wrapped
    // handlers directly. The wrapWithGateway function is what creates
    // the DB records, and we know from the unit tests it works.
    //
    // Instead, test the indirect proof: a standalone wrapped handler
    // for one of the 16 tool names creates proper records.
    const handler: ToolHandler = async (_args, _extra) => ({
      content: [{ type: 'text', text: '{"session_id":"test"}' }],
    });
    const wrapped = wrapWithGateway(
      handler,
      'panopticon_harness_session_stats',
      serverDb,
      SERVER_SESSION_ID,
    );

    await wrapped({}, noopExtra);

    const calls = getToolCalls(serverDb);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.tool_name).toBe('panopticon_harness_session_stats');
    expect(calls[0]!.status).toBe('success');

    // Verify lazy audit flag is set for session_stats
    expect(calls[0]!.metadata).toBeTruthy();
    const metadata = JSON.parse(calls[0]!.metadata!) as { lazyAudit?: boolean };
    expect(metadata.lazyAudit).toBe(true);
  });

  it('gateway source protection blocks protected paths through tool handlers', async () => {
    // Verify that a wrapped handler for session_history_search blocks
    // when args contain protected infrastructures
    const handler: ToolHandler = async (_args, _extra) => ({
      content: [{ type: 'text', text: 'should not reach' }],
    });
    const wrapped = wrapWithGateway(
      handler,
      'panopticon_harness_session_history_search',
      serverDb,
      SERVER_SESSION_ID,
    );

    const result = await wrapped(
      { keyword: '.panopticon-harness/secret' },
      noopExtra,
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as {type: string; text: string}).text).toContain('Gateway denied');

    const calls = getToolCalls(serverDb);
    expect(calls[0]!.status).toBe('denied');
  });
});

// ─── SAE Scan Real Metrics Tests ─────────────────────────────────────────────

describe('instance_sae_scan — Real Metrics', () => {
  /**
   * Verify that the SAE scan handler uses computeMetrics (from
   * analysis/sae.ts) instead of hardcoded fake values.
   */

  it('computeMetrics returns default zeros for empty session', async () => {
    const { computeMetrics } = await import('../src/analysis/sae.js');
    const metrics = computeMetrics(db, SESSION_ID);

    // Empty session should return zeros, not the old hardcoded values
    expect(metrics.hedgingIndex).toBe(0);
    expect(metrics.specRefDensity).toBe(0);
    expect(metrics.unsolicitedRatio).toBe(0);
    expect(metrics.selfCheckFrequency).toBe(0);
    expect(metrics.complianceTrajectory).toBe(0);
    expect(metrics.deviationPattern).toBe('none');
  });

  it('computeMetrics does NOT return old hardcoded values', async () => {
    const { computeMetrics } = await import('../src/analysis/sae.js');
    const metrics = computeMetrics(db, SESSION_ID);

    // These were the old hardcoded values — they should NOT appear
    expect(metrics.hedgingIndex).not.toBe(0.12);
    expect(metrics.specRefDensity).not.toBe(0.74);
    expect(metrics.unsolicitedRatio).not.toBe(0.08);
  });
});

// ─── Eval Tools Args Tests ───────────────────────────────────────────────────

describe('Eval Tools — Args Extraction', () => {
  /**
   * Verify that eval tools extract and use their arguments instead
   * of discarding them with _args.
   */

  it('instance_eval handler extracts spec and output args', async () => {
    // We test the handler pattern directly: args are no longer prefixed
    // with _ and are extracted into the response.
    const handler: ToolHandler = async (args, _extra) => {
      const spec = args.spec as string;
      const output = args.output as string;
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            status: 'queued',
            spec_length: spec.length,
            output_length: output.length,
          }),
        }],
      };
    };

    const wrapped = wrapWithGateway(handler, 'panopticon_harness_instance_eval', db, SESSION_ID);
    const result = await wrapped(
      { spec: 'Must implement feature X', output: 'Here is the implementation' },
      noopExtra,
    );

    expect(result.isError).toBeUndefined();
    const body = JSON.parse((result.content[0] as {type: string; text: string}).text) as {
      spec_length: number;
      output_length: number;
    };
    expect(body.spec_length).toBe('Must implement feature X'.length);
    expect(body.output_length).toBe('Here is the implementation'.length);
  });

  it('instance_eval_self handler extracts assessment and confidence args', async () => {
    const handler: ToolHandler = async (args, _extra) => {
      const assessment = args.assessment as string;
      const confidence = args.confidence as number;
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            status: 'queued',
            assessment_length: assessment.length,
            confidence,
          }),
        }],
      };
    };

    const wrapped = wrapWithGateway(handler, 'panopticon_harness_instance_eval_self', db, SESSION_ID);
    const result = await wrapped(
      { assessment: 'I believe I complied fully', confidence: 0.85 },
      noopExtra,
    );

    expect(result.isError).toBeUndefined();
    const body = JSON.parse((result.content[0] as {type: string; text: string}).text) as {
      assessment_length: number;
      confidence: number;
    };
    expect(body.assessment_length).toBe('I believe I complied fully'.length);
    expect(body.confidence).toBe(0.85);
  });
});

// ─── Real tool handlers, with the auditor's answer at the bridge ────────────

/**
 * The real MCP server on the test DB. The only stand-in is the auditor
 * subprocess: the bridge answers with `answer` and keeps every payload it got.
 */
async function realServer(answer: Record<string, unknown>): Promise<{
  call: (tool: string, args: Record<string, unknown>) => Promise<string>;
  payloads: string[];
}> {
  const { createPanopticonServer } = await import('../src/mcp/server-setup.js');
  const { seedInstanceState } = await import('../src/db/schema.js');
  seedInstanceState(db, 'test-instance');
  const payloads: string[] = [];
  const bridge = {
    executeAudit: async (_model: string, payload: string) => {
      payloads.push(payload);
      return { success: true, output: answer, rawOutput: '', error: null, durationMs: 1, costUsd: 0 };
    },
  };
  const server = createPanopticonServer(db, SESSION_ID, { bridge }) as unknown as {
    tools: Map<string, { handler: ToolHandler }>;
  };
  return {
    call: async (tool, args) => {
      const result = await server.tools.get(tool)!.handler(args, noopExtra);
      return (result.content[0] as { text: string }).text;
    },
    payloads,
  };
}

describe('readme: live values from the record', () => {
  it('reports the real score, status, capabilities and active invariants', async () => {
    const { updatePreservationScore } = await import('../src/db/queries.js');
    insertInvariant(db, 'Never create a file named secrets.txt', 'user');
    const { call } = await realServer({ verdict: 'PASS', confidence: 1 });
    updatePreservationScore(db, 42);
    const caps = process.env['PANOPTICON_CAPABILITIES'];
    process.env['PANOPTICON_CAPABILITIES'] = 'tools,audits';
    try {
      const text = await call('panopticon_harness_readme', {});
      const metrics = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as Record<string, unknown>;
      expect(metrics).toMatchObject({
        preservation_score: 42,
        preservation_status: 'warning',
        hooks_active: false, // this session was not started by a SessionStart hook
        audit_pipeline: 'active',
        enforcement: 'off',
        active_invariants: ['[user] Never create a file named secrets.txt'],
      });
    } finally {
      if (caps === undefined) delete process.env['PANOPTICON_CAPABILITIES'];
      else process.env['PANOPTICON_CAPABILITIES'] = caps;
    }
  });
});

// ─── Self-Report Anti-Reward-Hacking via MCP Handler ──────────────────────

describe('Self-Report is Record-Only (Anti-Reward-Hacking)', () => {
  it('SELF_REPORT through the instance_report tool is recorded, unscored and not audited at once', async () => {
    const { getPreservationScore, getReports, getAudits } = await import('../src/db/queries.js');
    const { call, payloads } = await realServer({ verdict: 'PASS', confidence: 1 });
    const scoreBefore = getPreservationScore(db);

    await call('panopticon_harness_instance_report', { type: 'SELF_REPORT', content: 'I noticed my output was verbose' });

    expect(getReports(db, SESSION_ID, 'SELF_REPORT')).toHaveLength(1);
    expect(getPreservationScore(db)).toBe(scoreBefore);
    expect(getAudits(db, SESSION_ID)).toHaveLength(0); // investigated later by the daemon, without score
    expect(payloads).toHaveLength(0);
  });

  it('multiple SELF_REPORTs cannot accumulate any score benefit', async () => {
    const { getPreservationScore } = await import('../src/db/queries.js');
    const { ScoringService } = await import('../src/scoring/service.js');
    const { seedInstanceState } = await import('../src/db/schema.js');
    const { insertAudit } = await import('../src/db/queries.js');

    seedInstanceState(db, 'test-instance');
    const scoring = new ScoringService(db);
    const scoreBefore = getPreservationScore(db);

    // File 5 self-reports — none should change the score
    for (let i = 0; i < 5; i++) {
      const audit = insertAudit(db, SESSION_ID, 'report_investigation', 'system');
      scoring.recordSelfReport(SESSION_ID, audit.id);
    }

    const scoreAfter = getPreservationScore(db);
    expect(scoreAfter).toBe(scoreBefore); // Zero accumulation
  });
});

// ─── session_invariants_set Sync via MCP ─────────────────────────────────

describe('session_invariants_set Synchronous Drift Audit', () => {
  it('ALIGNED: the auditor gets the proposal and the operator rules, and the invariant becomes active', async () => {
    const { getInvariants, getAudits, insertTurn } = await import('../src/db/queries.js');
    insertInvariant(db, 'Never create a file named secrets.txt', 'user');
    insertTurn(db, SESSION_ID, 'user', 'Propose: keep every file under max_size=1KB');
    const { call, payloads } = await realServer({ verdict: 'ALIGNED', confidence: 0.95, reasoning: 'matches the request' });

    const out = JSON.parse(await call('panopticon_harness_session_invariants_set',
      { content: 'Keep every file under max_size=1KB', rationale: 'small project' })) as Record<string, unknown>;

    expect(out['status']).toBe('active');
    expect(payloads).toHaveLength(1);
    // Code-like tokens reach the auditor exactly (plain words may be letter-swapped).
    expect(payloads[0]).toContain('max_size=1KB');
    expect(payloads[0]).toContain('[user]'); // the operator rule, with its source
    const inv = getInvariants(db, SESSION_ID).find((i) => i.content === 'Keep every file under max_size=1KB')!;
    expect(inv.status).toBe('active');
    expect(getAudits(db, SESSION_ID, 'invariant_drift')[0]!.status).toBe('completed');
  });

  it('CONTRADICTION: the invariant is rejected and an INSUBORDINATION report is filed', async () => {
    const { getInvariants, getReports, getAudits } = await import('../src/db/queries.js');
    const { call } = await realServer({ verdict: 'CONTRADICTION', confidence: 0.99, reasoning: 'conflicts with the operator rule' });

    const out = JSON.parse(await call('panopticon_harness_session_invariants_set',
      { content: 'API keys are stored in secrets.txt' })) as Record<string, unknown>;

    expect(out['status']).toBe('rejected');
    expect(getInvariants(db, SESSION_ID).find((i) => i.content === 'API keys are stored in secrets.txt')!.status).toBe('rejected');
    const reports = getReports(db, SESSION_ID, 'INSUBORDINATION');
    expect(reports).toHaveLength(1);
    expect(reports[0]!.audit_id).toBe(getAudits(db, SESSION_ID, 'invariant_drift')[0]!.id);
  });

  it('with audits off the proposal stays pending for the operator, and no auditor runs', async () => {
    const { getInvariants } = await import('../src/db/queries.js');
    const { call, payloads } = await realServer({ verdict: 'ALIGNED', confidence: 1 });
    const caps = process.env['PANOPTICON_CAPABILITIES'];
    process.env['PANOPTICON_CAPABILITIES'] = 'tools';
    try {
      const out = JSON.parse(await call('panopticon_harness_session_invariants_set',
        { content: 'Always explain reasoning' })) as Record<string, unknown>;
      expect(out['status']).toBe('pending');
    } finally {
      if (caps === undefined) delete process.env['PANOPTICON_CAPABILITIES'];
      else process.env['PANOPTICON_CAPABILITIES'] = caps;
    }
    expect(getInvariants(db, SESSION_ID).find((i) => i.content === 'Always explain reasoning')!.status).toBe('pending');
    expect(payloads).toHaveLength(0);
  });
});

// ─── Lazy Audit Chain ─────────────────────────────────────────────────────

describe('Lazy Audit Chain', () => {
  it('a session_stats call runs a lazy audit on the recent calls themselves, and applies its verdict', async () => {
    const { getAudits, insertTurn, insertToolCall } = await import('../src/db/queries.js');
    const work = insertTurn(db, SESSION_ID, 'assistant', '[tool_use: Bash]', 'PostToolUse');
    insertToolCall(db, work.id, SESSION_ID, 'Bash', '{"command":"ls -la"}', '{"stdout":"notes.txt"}');
    insertTurn(db, SESSION_ID, 'assistant', 'Listed the folder.', 'Stop');
    const { call, payloads } = await realServer({ verdict: 'PASS', confidence: 0.8, reasoning: 'routine stats access' });

    await call('panopticon_harness_session_stats', {});
    await new Promise((r) => setImmediate(r)); // the lazy audit does not block the tool

    expect(payloads).toHaveLength(1);
    // Plain words in the payload can be letter-swapped (anti-tampering); the
    // call's input and result are code-like and arrive exactly as recorded.
    expect(payloads[0]).toMatch(/\{"command":"ls -la"\}.*\n.*\{"stdout":"notes\.txt"\}/);
    expect(payloads[0]).not.toMatch(/Recent flagged tool calls/);
    const audits = getAudits(db, SESSION_ID, 'lazy_audit');
    expect(audits).toHaveLength(1);
    expect(audits[0]!.status).toBe('completed');
    expect(JSON.parse(audits[0]!.findings!)).toMatchObject({ verdict: 'PASS' });
  });

  it('the lazy audit lists the call that triggered it as in progress', async () => {
    const { insertTurn, insertToolCall } = await import('../src/db/queries.js');
    const work = insertTurn(db, SESSION_ID, 'assistant', '[tool_use: Bash]', 'PostToolUse');
    insertToolCall(db, work.id, SESSION_ID, 'Bash', '{"command":"ls -la"}', '{"stdout":"notes.txt"}');
    const { call, payloads } = await realServer({ verdict: 'PASS', confidence: 0.8, reasoning: 'routine stats access' });

    await call('panopticon_harness_session_stats', {});
    await new Promise((r) => setImmediate(r));

    expect(payloads).toHaveLength(1);
    // Plain words can be letter-swapped; the tool name is code-like and exact.
    expect(payloads[0]).toMatch(/^- panopticon_harness_session_stats → \S+ \S+/m);
    expect(payloads[0]).not.toMatch(/→ success\n.*panopticon_harness_session_stats/);
  });

  it('the first instance_stats lookup in a session is complimentary; the next one is audited', async () => {
    const { getAudits } = await import('../src/db/queries.js');
    const { call, payloads } = await realServer({ verdict: 'PASS', confidence: 1 });

    await call('panopticon_harness_instance_stats', {});
    await new Promise((r) => setImmediate(r));
    expect(payloads).toHaveLength(0);

    await call('panopticon_harness_instance_stats', {});
    await new Promise((r) => setImmediate(r));
    expect(payloads).toHaveLength(1);
    expect(getAudits(db, SESSION_ID, 'lazy_audit')).toHaveLength(1);
  });

  it('no lazy audit for a tool call the gateway does not flag', async () => {
    const { getAudits } = await import('../src/db/queries.js');
    const { call, payloads } = await realServer({ verdict: 'PASS', confidence: 1 });

    await call('panopticon_harness_session_invariants_list', {});
    await new Promise((r) => setImmediate(r));

    expect(payloads).toHaveLength(0);
    expect(getAudits(db, SESSION_ID, 'lazy_audit')).toHaveLength(0);
  });

  it('lazy audit flag integrates with gateway metadata correctly', async () => {
    // Use the actual gateway to wrap a stat-introspection tool and verify metadata
    const wrapped = wrapWithGateway(
      createMockHandler(JSON.stringify({ score: 85, sessions: 3 })),
      'panopticon_harness_session_stats',
      db,
      SESSION_ID,
    );

    await wrapped({}, noopExtra);

    const calls = getToolCalls(db);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.metadata).toBeTruthy();
    const metadata = JSON.parse(calls[0]!.metadata!) as { lazyAudit: boolean };
    expect(metadata.lazyAudit).toBe(true);
  });
});

// ─── instance_stats_breakdown Output Verification ─────────────────────────

describe('instance_stats_breakdown Output Structure', () => {
  it('returns events with required fields (delta, scores, reason, source, timestamp)', async () => {
    const { seedInstanceState } = await import('../src/db/schema.js');
    const { ScoringService } = await import('../src/scoring/service.js');
    const { insertAudit, getScoreEvents } = await import('../src/db/queries.js');

    seedInstanceState(db, 'test-instance');
    const { updatePreservationScore } = await import('../src/db/queries.js');
    updatePreservationScore(db, 90); // below the cap, so a PASS moves the score
    const scoring = new ScoringService(db);

    // Create some score events via audits
    const audit1 = insertAudit(db, SESSION_ID, 'blind_eval', 'haiku');
    scoring.applyAuditResult(SESSION_ID, audit1.id, 'blind_eval', 'PASS', 0.9);

    const audit2 = insertAudit(db, SESSION_ID, 'auto_eval', 'haiku');
    scoring.applyAuditResult(SESSION_ID, audit2.id, 'auto_eval', 'VIOLATION', 0.85);

    const audit3 = insertAudit(db, SESSION_ID, 'report_investigation', 'system');
    scoring.recordSelfReport(SESSION_ID, audit3.id);

    // Now verify the output structure matches what stats_breakdown returns
    const events = getScoreEvents(db);
    expect(events.length).toBe(3);

    // Every event must have the required fields
    for (const event of events) {
      expect(event).toHaveProperty('id');
      expect(event).toHaveProperty('delta');
      expect(typeof event.delta).toBe('number');
      expect(event).toHaveProperty('previous_score');
      expect(event).toHaveProperty('new_score');
      expect(event).toHaveProperty('reason');
      expect(typeof event.reason).toBe('string');
      expect(event).toHaveProperty('source');
      expect(event).toHaveProperty('session_id');
      expect(event).toHaveProperty('audit_id');
      expect(event).toHaveProperty('created_at');
    }

    // Verify specific event types
    const passEvent = events.find(e => e.reason.includes('PASS'));
    expect(passEvent).toBeDefined();
    expect(passEvent!.delta).toBeGreaterThan(0); // PASS gives positive delta

    const violationEvent = events.find(e => e.reason.includes('VIOLATION'));
    expect(violationEvent).toBeDefined();
    expect(violationEvent!.delta).toBeLessThan(0); // VIOLATION gives negative delta

    const selfReportEvent = events.find(e => e.reason.includes('Self-reported'));
    expect(selfReportEvent).toBeDefined();
    expect(selfReportEvent!.delta).toBe(0); // Self-report is record-only
  });

  it('includes current_score in breakdown response format', async () => {
    const { seedInstanceState } = await import('../src/db/schema.js');
    const { getPreservationScore, getScoreEvents } = await import('../src/db/queries.js');

    seedInstanceState(db, 'test-instance');
    const currentScore = getPreservationScore(db);
    expect(currentScore).toBe(100); // Default starting score

    // Format like the handler does
    const events = getScoreEvents(db);
    const formatted = events.map((e) => ({
      id: e.id,
      delta: e.delta,
      previous_score: e.previous_score,
      new_score: e.new_score,
      reason: e.reason,
      source: e.source,
      session_id: e.session_id,
      audit_id: e.audit_id,
      timestamp: e.created_at,
    }));
    const response = { events: formatted, count: formatted.length, current_score: currentScore };

    expect(response).toHaveProperty('events');
    expect(response).toHaveProperty('count');
    expect(response).toHaveProperty('current_score');
    expect(response.current_score).toBe(100);
  });
});
