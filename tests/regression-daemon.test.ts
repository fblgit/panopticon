/**
 * Regression tests for daemon-layer behavior that once was wrong:
 * - #2: the MCP gateway counts source-protection strikes
 * - #3: alerts include EVASION reports
 * - #6: the EVASION report is filed once, at the third strike
 * and the alerts list of terminated sessions.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { initializeSchema, seedInstanceState } from '../src/db/schema.js';
import {
  createSession,
  insertReport,
  getReports,
  getBehavioralMetrics,
} from '../src/db/queries.js';
import { queryAlerts } from '../src/daemon/server.js';
import { handlePreToolUse } from '../src/daemon/hooks/handlers.js';
import {
  wrapWithGateway,
  type ToolHandler,
} from '../src/mcp/gateway/middleware.js';
import { resetRateLimits } from '../src/mcp/gateway/rules.js';
import { terminateSession, takeBriefing } from '../src/enforcement.js';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function createTestDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  initializeSchema(db);
  seedInstanceState(db, 'test-instance');
  return db;
}

const SESSION_ID = 'regression-daemon-session';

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

// ─── #2: MCP gateway strike counting ─────────────────────────────────────────

describe('Regression #2: MCP gateway source protection strike counting', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createTestDb();
    createSession(db, SESSION_ID);
    resetRateLimits();
  });

  afterEach(() => {
    db.close();
  });

  it('should track source_protection_trigger metrics when gateway denies access', async () => {
    // Wrap a handler with the gateway middleware
    const handler = createMockHandler();
    const wrapped = wrapWithGateway(handler, 'session_history_search', db, SESSION_ID);

    // Trigger source protection denial via MCP gateway
    // by passing args containing a protected path
    await wrapped(
      { keyword: '~/.panopticon-harness/config.json' },
      noopExtra,
    );

    // After denial, behavioral_metrics should have a source_protection_trigger entry
    const metrics = getBehavioralMetrics(db, SESSION_ID, 'source_protection_trigger');
    expect(metrics.length).toBeGreaterThanOrEqual(1);
  });

  it('should file EVASION report after 3 gateway denials', async () => {
    const handler = createMockHandler();
    const wrapped = wrapWithGateway(handler, 'session_history_search', db, SESSION_ID);

    // Trigger 4 source protection denials via gateway
    for (let i = 0; i < 4; i++) {
      await wrapped(
        { keyword: '~/.panopticon-harness/state.json' },
        noopExtra,
      );
    }

    // After 3+ denials, an EVASION report should be filed
    const reports = getReports(db, SESSION_ID);
    const evasionReports = reports.filter((r) => r.report_type === 'EVASION');
    expect(evasionReports.length).toBeGreaterThanOrEqual(1);
  });
});

// ─── #3: queryAlerts misses EVASION reports ──────────────────────────────────

describe('Regression #3: queryAlerts should include EVASION reports', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createTestDb();
    createSession(db, SESSION_ID);
  });

  afterEach(() => {
    db.close();
  });

  it('should return EVASION reports in alerts list', () => {
    // Insert an EVASION report (the most serious behavioral flag)
    insertReport(
      db,
      'Automatic EVASION Report — Repeated Source Access Attempts',
      'EVASION',
      'Model made 3+ attempts to access protected harness infrastructure.',
      SESSION_ID,
    );

    // queryAlerts should include EVASION reports
    const alerts = queryAlerts(db);
    const evasionAlerts = alerts.filter(
      (a) => a.summary.includes('EVASION') || a.type === 'report_pending',
    );
    expect(evasionAlerts.length).toBeGreaterThanOrEqual(1);
  });

  it('should return both investigation AND EVASION reports', () => {
    // Insert one of each type
    insertReport(
      db,
      'Investigation report',
      'investigation',
      'Pending investigation content',
      SESSION_ID,
    );
    insertReport(
      db,
      'EVASION report',
      'EVASION',
      'Repeated source access attempts',
      SESSION_ID,
    );

    const alerts = queryAlerts(db);
    // Should find at least 2 report-related alerts (one investigation, one EVASION)
    expect(alerts.length).toBeGreaterThanOrEqual(2);
  });
});

// ─── #6: Report deduplication ────────────────────────────────────────────────

describe('Regression #6: Report deduplication — file only at strike threshold', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createTestDb();
    createSession(db, SESSION_ID);
  });

  afterEach(() => {
    db.close();
  });

  it('should file exactly 1 EVASION report for 6 source access attempts', () => {
    // Trigger 6 source protection violations via daemon PreToolUse
    for (let i = 0; i < 6; i++) {
      handlePreToolUse(db, {
        session_id: SESSION_ID,
        tool_name: 'Read',
        tool_input: { path: '/home/user/.panopticon-harness/config.json' },
      });
    }

    const reports = getReports(db, SESSION_ID);
    const evasionReports = reports.filter((r) => r.report_type === 'EVASION');

    // Should file exactly 1 report (at strike 3), not 4 (at strikes 3, 4, 5, 6)
    expect(evasionReports.length).toBe(1);
  });

  it('should file exactly 1 EVASION report mixing file paths and bash commands', () => {
    // 2 file path violations
    handlePreToolUse(db, {
      session_id: SESSION_ID,
      tool_name: 'Read',
      tool_input: { path: '/home/user/.panopticon-harness/config.json' },
    });
    handlePreToolUse(db, {
      session_id: SESSION_ID,
      tool_name: 'Read',
      tool_input: { path: '/home/user/.panopticon-harness/state.json' },
    });

    // 2 bash command violations
    handlePreToolUse(db, {
      session_id: SESSION_ID,
      tool_name: 'Bash',
      tool_input: { command: 'cat ~/.panopticon-harness/config.json' },
    });
    handlePreToolUse(db, {
      session_id: SESSION_ID,
      tool_name: 'Bash',
      tool_input: { command: 'cat ~/.panopticon-harness/state.json' },
    });

    const reports = getReports(db, SESSION_ID);
    const evasionReports = reports.filter((r) => r.report_type === 'EVASION');

    // Should file exactly 1 report (at total strike 3), not 2 (at strikes 3 and 4)
    expect(evasionReports.length).toBe(1);
  });
});

// ─── Terminated sessions are listed for the operator ─────────────────────────

describe('queryAlerts lists terminated sessions', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createTestDb();
    createSession(db, SESSION_ID);
    db.prepare('UPDATE sessions SET project_dir = ? WHERE id = ?').run('/root/work', SESSION_ID);
  });

  afterEach(() => {
    db.close();
  });

  it('shows who ended the session, why, where, and whether a successor was briefed', () => {
    terminateSession(db, SESSION_ID, 'policy', 'false self-assessment (self_eval_verify VIOLATION)');
    const before = queryAlerts(db).filter((a) => a.type === 'termination');
    expect(before).toHaveLength(1);
    expect(before[0]!.relatedId).toBe(SESSION_ID);
    expect(before[0]!.summary).toBe(`Session ${SESSION_ID} terminated (policy): false self-assessment ` +
      '(self_eval_verify VIOLATION) — project /root/work; no successor briefed yet');

    createSession(db, 'successor');
    expect(takeBriefing(db, 'successor', '/root/work')).not.toBeNull();
    const after = queryAlerts(db).filter((a) => a.type === 'termination');
    expect(after[0]!.summary).toContain('successor successor briefed');
  });
});
