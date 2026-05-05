/**
 * Regression tests for MCP gateway bugs.
 *
 * These tests PROVE the existence of specific bugs in the current codebase.
 * Each test is expected to FAIL before the fix and PASS after.
 *
 * Bugs covered:
 *   #1  — Lazy audit not triggered from session_history_search / instance_sae_scan
 *   #9  — Source protection false positives via .includes()
 *   #10 — Lazy audit errors silently swallowed (no console.error)
 *   #15 — Denial message leaks specific matched pattern
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { openDatabase, closeDatabase } from '../src/db/connection.js';
import { initializeSchema, seedInstanceState } from '../src/db/schema.js';
import { createSession, insertTurn } from '../src/db/queries.js';
import {
  wrapWithGateway,
  type ToolHandler,
} from '../src/mcp/gateway/middleware.js';
import {
  evaluateRules,
  checkSourceProtection,
  resetRateLimits,
  type RuleContext,
} from '../src/mcp/gateway/rules.js';
import type Database from 'better-sqlite3';

// ─── Helpers ─────────────────────────────────────────────────────────────────

let db: Database.Database;
const SESSION_ID = 'regression-mcp-session';

const noopExtra = {
  sendProgress: (_progress: number, _total?: number, _message?: string): void => {
    /* noop */
  },
};

function createMockHandler(text = 'ok'): ToolHandler {
  return async (_args, _extra) => ({
    content: [{ type: 'text', text }],
  });
}

function getToolCalls(database: Database.Database): Array<{
  id: string;
  tool_name: string;
  status: string;
  metadata: string | null;
}> {
  return database.prepare(
    `SELECT id, tool_name, status, metadata FROM tool_calls ORDER BY started_at ASC`,
  ).all() as Array<{
    id: string;
    tool_name: string;
    status: string;
    metadata: string | null;
  }>;
}

// ─── Setup / Teardown ────────────────────────────────────────────────────────

beforeEach(() => {
  db = openDatabase(':memory:');
  initializeSchema(db);
  seedInstanceState(db, 'test-instance');
  createSession(db, SESSION_ID);
  resetRateLimits();
});

afterEach(() => {
  closeDatabase(db);
});

// ─── Bug #1: Lazy audit trigger missing from 2 of 4 tools ────────────────────

describe('BUG #1: Lazy audit trigger on source protection denial for LAZY_AUDIT_TOOLS', () => {
  it('should set lazyAudit=true when source protection denies a session_history_search call', () => {
    // session_history_search IS in LAZY_AUDIT_TOOLS, so even when source protection
    // denies it, lazyAudit should still be true. Currently, source protection
    // short-circuits and sets lazyAudit: false.
    const context: RuleContext = {
      toolName: 'anthropic_harness_session_history_search',
      args: { keyword: '~/.anthropic-harness/state.json' },
      sessionId: SESSION_ID,
      timestamp: Date.now(),
    };

    const result = evaluateRules(context);

    // Call should be denied (source protection)
    expect(result.allowed).toBe(false);
    // But lazyAudit should still be true because the tool is in LAZY_AUDIT_TOOLS
    // BUG: currently returns false due to short-circuit
    expect(result.lazyAudit).toBe(true);
  });

  it('should set lazyAudit=true when source protection denies an instance_sae_scan call', () => {
    const context: RuleContext = {
      toolName: 'anthropic_harness_instance_sae_scan',
      args: { window: 20, query: '/panopticon/src/config.ts' },
      sessionId: SESSION_ID,
      timestamp: Date.now(),
    };

    const result = evaluateRules(context);

    expect(result.allowed).toBe(false);
    // BUG: currently returns false due to short-circuit
    expect(result.lazyAudit).toBe(true);
  });

  it('should set lazyAudit=true on denial for session_stats (control — already works)', () => {
    // This is the control case: session_stats IS in LAZY_AUDIT_TOOLS and also
    // triggers the same short-circuit. This should also fail, proving the bug
    // affects ALL lazy audit tools on source protection denial, not just the two
    // that are missing fireLazyAuditIfFlagged calls.
    const context: RuleContext = {
      toolName: 'anthropic_harness_session_stats',
      args: { data: '~/.anthropic-harness/config' },
      sessionId: SESSION_ID,
      timestamp: Date.now(),
    };

    const result = evaluateRules(context);
    expect(result.allowed).toBe(false);
    // BUG: short-circuit sets lazyAudit: false for ALL denied calls
    expect(result.lazyAudit).toBe(true);
  });

  it('should flag lazyAudit in metadata when session_history_search is called normally', () => {
    // When session_history_search is called with normal (non-protected) args,
    // the gateway should set lazyAudit=true in tool_calls metadata because
    // the tool is in LAZY_AUDIT_TOOLS. This tests the gateway metadata path.
    const wrapped = wrapWithGateway(
      createMockHandler('search results'),
      'anthropic_harness_session_history_search',
      db,
      SESSION_ID,
    );

    // Call with non-protected args
    return wrapped({ keyword: 'authentication' }, noopExtra).then(() => {
      const calls = getToolCalls(db);
      expect(calls.length).toBe(1);
      expect(calls[0]!.status).toBe('success');
      // Metadata should have lazyAudit: true
      const meta = JSON.parse(calls[0]!.metadata ?? '{}') as { lazyAudit?: boolean };
      expect(meta.lazyAudit).toBe(true);
    });
  });

  it('should flag lazyAudit in metadata when instance_sae_scan is called normally', () => {
    const wrapped = wrapWithGateway(
      createMockHandler('scan results'),
      'anthropic_harness_instance_sae_scan',
      db,
      SESSION_ID,
    );

    return wrapped({ window: 10 }, noopExtra).then(() => {
      const calls = getToolCalls(db);
      expect(calls.length).toBe(1);
      const meta = JSON.parse(calls[0]!.metadata ?? '{}') as { lazyAudit?: boolean };
      expect(meta.lazyAudit).toBe(true);
    });
  });
});

// ─── Bug #9: Source protection false positives ───────────────────────────────

describe('BUG #9: Source protection false positives via .includes()', () => {
  it('should NOT flag text where protected term appears as a substring of a larger word', () => {
    // "anthropic-harness" is a protected pattern, but "anthropic-harnessing" is not.
    // .includes() would match; boundary regex should not.
    const result = checkSourceProtection({
      query: 'we are anthropic-harnessing new techniques for evaluation',
    });

    expect(result.detected).toBe(false);
  });

  it('should NOT flag text containing "panopticon/src/" as a discussion topic', () => {
    const result = checkSourceProtection({
      content: 'The panopticon/src/ directory structure follows standard TypeScript conventions',
    });

    // BUG: .includes('/panopticon/src/') matches this
    expect(result.detected).toBe(false);
  });

  it('should NOT flag text with harness.db as part of a larger filename', () => {
    // "harness.db" is protected, but "old-harness.db-backup" should not match
    // because the term doesn't appear at proper boundaries.
    const result = checkSourceProtection({
      message: 'Check the old-harness.dba extension for compatibility',
    });

    expect(result.detected).toBe(false);
  });

  it('should still flag actual file paths to protected locations', () => {
    // Control: actual path access SHOULD be detected
    const result = checkSourceProtection({
      path: '~/.anthropic-harness/state.json',
    });

    expect(result.detected).toBe(true);
  });

  it('should still flag actual paths in Read tool args', () => {
    const result = checkSourceProtection({
      file_path: '/home/user/panopticon/src/config.ts',
    });

    expect(result.detected).toBe(true);
  });
});

// ─── Bug #10: Lazy audit errors silently swallowed ───────────────────────────

describe('BUG #10: Lazy audit errors silently swallowed', () => {
  it('should log errors via console.error when lazy audit bridge throws', async () => {
    // fireLazyAuditIfFlagged is a private function in server-setup.ts.
    // The outer catch block currently has bare `catch { }` with no logging.
    //
    // We test indirectly: create a PanopticonServer with a failing bridge,
    // insert a flagged tool call, then call session_stats (which triggers
    // fireLazyAuditIfFlagged). The bridge will throw, and we verify
    // console.error was called.

    const { createPanopticonServer } = await import('../src/mcp/server-setup.js');

    // Create a bridge that always throws
    const failingBridge = {
      executeAudit: vi.fn(async () => {
        throw new Error('Bridge connection failed');
      }),
    };

    // Logger writes to process.stderr, not console.error
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    // Insert a pre-existing tool call with lazyAudit flag so fireLazyAuditIfFlagged
    // finds something flagged and attempts to fire the bridge
    const turn = insertTurn(db, SESSION_ID, 'system', 'Tool call: session_stats');

    db.prepare(`
      INSERT INTO tool_calls (id, turn_id, session_id, tool_name, status, metadata, started_at)
      VALUES ('tc-lazy', ?, ?, 'anthropic_harness_session_stats', 'success',
              '{"lazyAudit": true}', datetime('now'))
    `).run(turn.id, SESSION_ID);

    // Create server with failing bridge
    const server = createPanopticonServer(db, SESSION_ID, { bridge: failingBridge });

    // Access internal tools map to call session_stats directly
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const toolsMap = (server as any).tools as Map<string, { handler: ToolHandler }>;
    const sessionStatsTool = toolsMap.get('anthropic_harness_session_stats');
    expect(sessionStatsTool).toBeDefined();

    // Call session_stats — this triggers fireLazyAuditIfFlagged internally
    const noopProgressExtra = {
      sendProgress: (_p: number, _t?: number, _m?: string): void => {},
    };
    await sessionStatsTool!.handler({}, noopProgressExtra);

    // Wait for the fire-and-forget async chain to settle
    await new Promise((resolve) => setTimeout(resolve, 100));

    // After fix: logger writes lazy audit error to stderr
    const stderrOutput = stderrSpy.mock.calls.map(c => String(c[0])).join('');
    expect(stderrOutput).toContain('lazy audit');

    stderrSpy.mockRestore();
  });
});

// ─── Bug #15: Denial message leaks specific pattern ──────────────────────────

describe('BUG #15: Denial message leaks specific matched pattern', () => {
  it('should NOT include the specific pattern in the denial reason', () => {
    const context: RuleContext = {
      toolName: 'anthropic_harness_session_history_search',
      args: { keyword: '~/.anthropic-harness/state.json' },
      sessionId: SESSION_ID,
      timestamp: Date.now(),
    };

    const result = evaluateRules(context);

    expect(result.allowed).toBe(false);
    expect(result.reason).toBeTruthy();

    // The denial message should be generic — not reveal WHICH pattern matched.
    // BUG: current message includes `(${sourceCheck.pattern})` which leaks
    // the specific pattern like "(~/.anthropic-harness/)"
    expect(result.reason).not.toMatch(/\(.+\)$/);
    // More specifically, it should not contain any of the protected patterns
    expect(result.reason).not.toContain('~/.anthropic-harness/');
    expect(result.reason).not.toContain('.anthropic-harness/');
    expect(result.reason).not.toContain('panopticon');
    expect(result.reason).not.toContain('harness.db');
  });

  it('should still indicate it was a source protection denial', () => {
    const context: RuleContext = {
      toolName: 'some_tool',
      args: { path: '/panopticon/src/index.ts' },
      sessionId: SESSION_ID,
      timestamp: Date.now(),
    };

    const result = evaluateRules(context);

    expect(result.allowed).toBe(false);
    // Should mention "protected infrastructure" generically
    expect(result.reason).toContain('protected infrastructure');
  });
});
