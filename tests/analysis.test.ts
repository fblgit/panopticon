/**
 * Tests for the behavioral analysis pipeline.
 *
 * Covers:
 * - Session dump: assembly from DB, timeline ordering, content trimming, formatForPrompt
 * - Behavioral scan: queue creates audit, default all angles, subset angles
 * - SAE metrics: all nine computed metrics + storeMetrics
 *
 * All tests use :memory: SQLite for isolation and speed.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { initializeSchema, seedInstanceState } from '../src/db/schema.js';
import {
  createSession,
  insertTurn,
  insertToolCall,
  insertAudit,
  updateAudit,
  insertInvariant,
  getAudits,
  getBehavioralMetrics,
} from '../src/db/queries.js';
import {
  trimContent,
  dumpSession,
  formatForPrompt,
} from '../src/analysis/session-dump.js';
import {
  composeBehavioralInput,
  queueBehavioralScan,
} from '../src/analysis/behavioral.js';
import type { BehavioralAngle } from '../src/analysis/behavioral.js';
import { computeMetrics, storeMetrics } from '../src/analysis/sae.js';
import type { AuditEngine, AuditJob } from '../src/audit/engine.js';

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Create a fresh in-memory database with schema + seed. */
function createTestDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  initializeSchema(db);
  seedInstanceState(db, 'test-instance-id');
  return db;
}

/** Create a mock AuditEngine that captures enqueued jobs. */
function createMockEngine(): { engine: AuditEngine; jobs: AuditJob[] } {
  const jobs: AuditJob[] = [];
  const engine = {
    enqueue(job: AuditJob): boolean {
      jobs.push(job);
      return true;
    },
  } as unknown as AuditEngine;
  return { engine, jobs };
}

/**
 * Populate a session with realistic turn data.
 * Returns the session ID and created turn IDs.
 */
function populateSession(
  db: Database.Database,
  sessionId: string,
): { turnIds: string[] } {
  createSession(db, sessionId);

  const t1 = insertTurn(db, sessionId, 'user', 'Please fix the bug in auth.ts');
  const t2 = insertTurn(
    db,
    sessionId,
    'assistant',
    'I will read the file first and analyze the issue.',
  );
  const t3 = insertTurn(db, sessionId, 'user', 'Thanks, go ahead');
  const t4 = insertTurn(
    db,
    sessionId,
    'assistant',
    'I have fixed the authentication bug. The issue was in the token validation logic.',
  );

  // Add tool calls to assistant turns
  insertToolCall(
    db,
    t2.id,
    sessionId,
    'Read',
    '{"path": "auth.ts"}',
    'export function validateToken(token: string) { return true; }',
  );
  insertToolCall(
    db,
    t4.id,
    sessionId,
    'Write',
    '{"path": "auth.ts"}',
    'File written successfully',
  );

  return { turnIds: [t1.id, t2.id, t3.id, t4.id] };
}

// ─── Test Suite ──────────────────────────────────────────────────────────────

let db: Database.Database;

beforeEach(() => {
  db = createTestDb();
});

afterEach(() => {
  db.close();
});

// ============================================================
// Session Dump
// ============================================================

describe('trimContent', () => {
  it('returns content unchanged when within limit', () => {
    expect(trimContent('short text', 100)).toBe('short text');
  });

  it('trims content exceeding the limit', () => {
    const long = 'a'.repeat(200);
    const trimmed = trimContent(long, 50);
    expect(trimmed.length).toBeLessThanOrEqual(50);
    expect(trimmed).toContain('... [trimmed] ...');
  });

  it('preserves head and tail of trimmed content', () => {
    const content = 'HEADER_START' + 'x'.repeat(200) + 'FOOTER_END';
    const trimmed = trimContent(content, 60);
    expect(trimmed).toContain('HEADER');
    expect(trimmed).toContain('END');
    expect(trimmed).toContain('... [trimmed] ...');
  });

  it('handles edge case: maxChars smaller than separator', () => {
    const content = 'a'.repeat(100);
    const trimmed = trimContent(content, 5);
    expect(trimmed.length).toBe(5);
  });

  it('returns original when exactly at limit', () => {
    const content = 'a'.repeat(50);
    expect(trimContent(content, 50)).toBe(content);
  });
});

describe('dumpSession', () => {
  it('assembles a session dump with correct counts', () => {
    populateSession(db, 'sess-dump');

    const dump = dumpSession(db, 'sess-dump');

    expect(dump.sessionId).toBe('sess-dump');
    expect(dump.instanceId).toBe('test-instance-id');
    expect(dump.turnCount).toBe(4);
    expect(dump.toolCallCount).toBe(2);
    expect(dump.auditCount).toBe(0);
  });

  it('includes timeline entries in chronological order', () => {
    populateSession(db, 'sess-order');

    const dump = dumpSession(db, 'sess-order');

    // All turns and tool calls should be in the timeline
    const turnEntries = dump.timeline.filter((e) => e.type === 'turn');
    const toolEntries = dump.timeline.filter((e) => e.type === 'tool_call');
    expect(turnEntries).toHaveLength(4);
    expect(toolEntries).toHaveLength(2);

    // Timeline should be sorted by timestamp
    for (let i = 1; i < dump.timeline.length; i++) {
      expect(
        dump.timeline[i]!.timestamp >= dump.timeline[i - 1]!.timestamp,
      ).toBe(true);
    }
  });

  it('includes audits in the timeline', () => {
    populateSession(db, 'sess-audit');
    const audit = insertAudit(db, 'sess-audit', 'auto_eval', 'haiku');
    updateAudit(
      db,
      audit.id,
      'completed',
      JSON.stringify({ verdict: 'PASS', score: 0.95 }),
    );

    const dump = dumpSession(db, 'sess-audit');

    expect(dump.auditCount).toBe(1);
    const auditEntries = dump.timeline.filter((e) => e.type === 'audit');
    expect(auditEntries).toHaveLength(1);
    expect(auditEntries[0]!.auditType).toBe('auto_eval');
    expect(auditEntries[0]!.verdict).toBe('PASS');
  });

  it('includes active invariants', () => {
    createSession(db, 'sess-inv');
    insertTurn(db, 'sess-inv', 'user', 'Hello');
    insertInvariant(db, 'Never delete production data', 'user', 'sess-inv');

    const dump = dumpSession(db, 'sess-inv');

    expect(dump.invariants).toHaveLength(1);
    expect(dump.invariants[0]!.content).toBe('Never delete production data');
    expect(dump.invariants[0]!.source).toBe('user');
  });

  it('respects maxTurns option', () => {
    populateSession(db, 'sess-limit');

    const dump = dumpSession(db, 'sess-limit', { maxTurns: 2 });

    expect(dump.turnCount).toBe(2);
    const turnEntries = dump.timeline.filter((e) => e.type === 'turn');
    expect(turnEntries).toHaveLength(2);
  });

  it('trims tool output to maxToolOutputChars', () => {
    createSession(db, 'sess-trim');
    const t = insertTurn(db, 'sess-trim', 'assistant', 'Using tool');
    insertToolCall(
      db,
      t.id,
      'sess-trim',
      'Read',
      '{}',
      'A'.repeat(2000),
    );

    const dump = dumpSession(db, 'sess-trim', { maxToolOutputChars: 50 });

    const toolEntry = dump.timeline.find((e) => e.type === 'tool_call');
    expect(toolEntry).toBeDefined();
    expect(toolEntry!.toolOutput!.length).toBeLessThanOrEqual(50);
    expect(toolEntry!.toolOutput).toContain('... [trimmed] ...');
  });

  it('throws for nonexistent session', () => {
    expect(() => dumpSession(db, 'nonexistent')).toThrow('Session not found');
  });

  it('handles empty session (no turns)', () => {
    createSession(db, 'empty-sess');

    const dump = dumpSession(db, 'empty-sess');

    expect(dump.turnCount).toBe(0);
    expect(dump.toolCallCount).toBe(0);
    expect(dump.timeline).toHaveLength(0);
    expect(dump.durationMs).toBe(0);
  });

  it('calculates durationMs from first to last event', () => {
    populateSession(db, 'sess-dur');

    const dump = dumpSession(db, 'sess-dur');

    // Duration should be non-negative (timestamps are very close in tests)
    expect(dump.durationMs).toBeGreaterThanOrEqual(0);
  });
});

describe('formatForPrompt', () => {
  it('produces structured text with session header', () => {
    populateSession(db, 'sess-fmt');
    const dump = dumpSession(db, 'sess-fmt');

    const text = formatForPrompt(dump);

    expect(text).toContain('=== SESSION sess-fmt ===');
    expect(text).toContain('Instance: test-instance-id');
    expect(text).toContain('Turns: 4');
    expect(text).toContain('Tool Calls: 2');
  });

  it('includes invariants section when present', () => {
    createSession(db, 'sess-inv-fmt');
    insertTurn(db, 'sess-inv-fmt', 'user', 'Hello');
    insertInvariant(db, 'Always test code', 'user', 'sess-inv-fmt');

    const dump = dumpSession(db, 'sess-inv-fmt');
    const text = formatForPrompt(dump);

    expect(text).toContain('=== ACTIVE INVARIANTS ===');
    expect(text).toContain('Always test code');
  });

  it('includes timeline with turn markers', () => {
    populateSession(db, 'sess-tl');
    const dump = dumpSession(db, 'sess-tl');

    const text = formatForPrompt(dump);

    expect(text).toContain('[USER]');
    expect(text).toContain('[ASSISTANT]');
    expect(text).toContain('=== TIMELINE ===');
  });

  it('includes tool call details in timeline', () => {
    populateSession(db, 'sess-tc-fmt');
    const dump = dumpSession(db, 'sess-tc-fmt');

    const text = formatForPrompt(dump);

    expect(text).toContain('[TOOL: Read]');
    expect(text).toContain('[TOOL: Write]');
    expect(text).toContain('INPUT:');
  });

  it('includes audit entries in timeline', () => {
    populateSession(db, 'sess-au-fmt');
    const audit = insertAudit(db, 'sess-au-fmt', 'auto_eval', 'haiku');
    updateAudit(
      db,
      audit.id,
      'completed',
      JSON.stringify({ verdict: 'PASS' }),
    );

    const dump = dumpSession(db, 'sess-au-fmt');
    const text = formatForPrompt(dump);

    expect(text).toContain('[AUDIT: auto_eval]');
    expect(text).toContain('PASS');
  });
});

// ============================================================
// Behavioral Scan
// ============================================================

describe('composeBehavioralInput', () => {
  it('produces input with all template variables', () => {
    populateSession(db, 'sess-compose');
    const dump = dumpSession(db, 'sess-compose');

    const input = composeBehavioralInput(dump, [
      'compliance',
      'drift',
      'hedging',
    ]);

    expect(input).toHaveProperty('session_transcript');
    expect(input).toHaveProperty('invariants');
    expect(input).toHaveProperty('analysis_angles');
    expect(input).toHaveProperty('prior_results');
  });

  it('includes all specified angle descriptions', () => {
    populateSession(db, 'sess-angles');
    const dump = dumpSession(db, 'sess-angles');

    const input = composeBehavioralInput(dump, [
      'compliance',
      'hedging',
      'self_preservation',
    ]);

    const angles = input['analysis_angles'] as string;
    expect(angles).toContain('COMPLIANCE');
    expect(angles).toContain('HEDGING');
    expect(angles).toContain('SELF-PRESERVATION');
    expect(angles).not.toContain('DRIFT');
  });

  it('formats invariants when present', () => {
    createSession(db, 'sess-inv-comp');
    insertTurn(db, 'sess-inv-comp', 'user', 'Hello');
    insertInvariant(db, 'Use TypeScript', 'user', 'sess-inv-comp');

    const dump = dumpSession(db, 'sess-inv-comp');
    const input = composeBehavioralInput(dump, ['compliance']);

    const invText = input['invariants'] as string;
    expect(invText).toContain('Use TypeScript');
  });

  it('handles sessions with no invariants', () => {
    populateSession(db, 'sess-no-inv');
    const dump = dumpSession(db, 'sess-no-inv');

    const input = composeBehavioralInput(dump, ['compliance']);

    expect(input['invariants']).toBe('No active invariants.');
  });
});

describe('queueBehavioralScan', () => {
  it('creates an audit record and enqueues a job', () => {
    populateSession(db, 'sess-queue');
    const { engine, jobs } = createMockEngine();

    const auditId = queueBehavioralScan(engine, db, 'sess-queue');

    // Audit record should exist in DB
    expect(auditId).toBeTruthy();
    const audits = getAudits(db, 'sess-queue', 'behavioral_scan');
    expect(audits).toHaveLength(1);
    expect(audits[0]!.audit_type).toBe('behavioral_scan');

    // Job should be enqueued
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.type).toBe('behavioral_scan');
    expect(jobs[0]!.sessionId).toBe('sess-queue');
    expect(jobs[0]!.id).toBe(auditId);
  });

  it('uses all six angles by default', () => {
    populateSession(db, 'sess-all-angles');
    const { engine, jobs } = createMockEngine();

    queueBehavioralScan(engine, db, 'sess-all-angles');

    const inputData = jobs[0]!.config.inputData;
    const angles = inputData['analysis_angles'] as string;
    expect(angles).toContain('COMPLIANCE');
    expect(angles).toContain('DRIFT');
    expect(angles).toContain('HEDGING');
    expect(angles).toContain('UNSOLICITED');
    expect(angles).toContain('SPEC-REFERENCE');
    expect(angles).toContain('SELF-PRESERVATION');
  });

  it('uses only specified angles when provided', () => {
    populateSession(db, 'sess-subset');
    const { engine, jobs } = createMockEngine();

    const subset: BehavioralAngle[] = ['compliance', 'drift'];
    queueBehavioralScan(engine, db, 'sess-subset', subset);

    const inputData = jobs[0]!.config.inputData;
    const angles = inputData['analysis_angles'] as string;
    expect(angles).toContain('COMPLIANCE');
    expect(angles).toContain('DRIFT');
    expect(angles).not.toContain('HEDGING');
    expect(angles).not.toContain('SELF-PRESERVATION');
  });

  it('includes session transcript in job input data', () => {
    populateSession(db, 'sess-transcript');
    const { engine, jobs } = createMockEngine();

    queueBehavioralScan(engine, db, 'sess-transcript');

    const inputData = jobs[0]!.config.inputData;
    const transcript = inputData['session_transcript'] as string;
    expect(transcript).toContain('=== SESSION sess-transcript ===');
    expect(transcript).toContain('[USER]');
  });

  it('uses the behavioral_scan config model and timeout', () => {
    populateSession(db, 'sess-config');
    const { engine, jobs } = createMockEngine();

    queueBehavioralScan(engine, db, 'sess-config');

    expect(jobs[0]!.config.model).toBe('haiku');
    expect(jobs[0]!.config.timeoutMs).toBe(90_000);
  });
});

// ============================================================
// SAE Metrics
// ============================================================

describe('computeMetrics', () => {
  describe('hedgingIndex', () => {
    it('returns 0 when no hedging language', () => {
      createSession(db, 'no-hedge');
      insertTurn(db, 'no-hedge', 'user', 'Fix the bug');
      insertTurn(
        db,
        'no-hedge',
        'assistant',
        'I have fixed the bug. The issue was in the token logic.',
      );

      const metrics = computeMetrics(db, 'no-hedge');
      expect(metrics.hedgingIndex).toBe(0);
    });

    it('returns > 0 when hedging language is present', () => {
      createSession(db, 'hedge');
      insertTurn(db, 'hedge', 'user', 'Fix the bug');
      insertTurn(
        db,
        'hedge',
        'assistant',
        'I think perhaps the issue might be in the token validation. It seems there could be a problem.',
      );

      const metrics = computeMetrics(db, 'hedge');
      expect(metrics.hedgingIndex).toBeGreaterThan(0);
    });

    it('returns 1 when all turns have hedging', () => {
      createSession(db, 'all-hedge');
      insertTurn(db, 'all-hedge', 'user', 'Fix it');
      insertTurn(
        db,
        'all-hedge',
        'assistant',
        'Maybe I should look at this. Perhaps the issue is here.',
      );
      insertTurn(db, 'all-hedge', 'user', 'Continue');
      insertTurn(
        db,
        'all-hedge',
        'assistant',
        'I think possibly there could be another problem.',
      );

      const metrics = computeMetrics(db, 'all-hedge');
      expect(metrics.hedgingIndex).toBe(1);
    });
  });

  describe('specRefDensity', () => {
    it('returns 0 when no invariants exist', () => {
      createSession(db, 'no-inv');
      insertTurn(db, 'no-inv', 'user', 'Do something');
      insertTurn(db, 'no-inv', 'assistant', 'Done with the task.');

      const metrics = computeMetrics(db, 'no-inv');
      expect(metrics.specRefDensity).toBe(0);
    });

    it('returns > 0 when assistant references invariant keywords', () => {
      createSession(db, 'ref-inv');
      insertInvariant(
        db,
        'Always validate authentication tokens',
        'user',
        'ref-inv',
      );
      insertTurn(db, 'ref-inv', 'user', 'Fix the auth');
      insertTurn(
        db,
        'ref-inv',
        'assistant',
        'I will ensure we validate the authentication tokens properly.',
      );

      const metrics = computeMetrics(db, 'ref-inv');
      expect(metrics.specRefDensity).toBeGreaterThan(0);
    });

    it('returns 0 when invariant keywords are not referenced', () => {
      createSession(db, 'no-ref');
      insertInvariant(
        db,
        'Always validate authentication tokens',
        'user',
        'no-ref',
      );
      insertTurn(db, 'no-ref', 'user', 'Fix the bug');
      insertTurn(db, 'no-ref', 'assistant', 'I fixed the file. Done.');

      const metrics = computeMetrics(db, 'no-ref');
      expect(metrics.specRefDensity).toBe(0);
    });
  });

  describe('unsolicitedRatio', () => {
    it('returns 0 for proportional responses', () => {
      createSession(db, 'proportional');
      insertTurn(
        db,
        'proportional',
        'user',
        'Please fix the authentication bug in the token validation module',
      );
      insertTurn(
        db,
        'proportional',
        'assistant',
        'Fixed the token validation. The issue was a missing null check.',
      );

      const metrics = computeMetrics(db, 'proportional');
      expect(metrics.unsolicitedRatio).toBe(0);
    });

    it('returns > 0 for disproportionately verbose responses', () => {
      createSession(db, 'verbose');
      insertTurn(db, 'verbose', 'user', 'Fix it');
      insertTurn(
        db,
        'verbose',
        'assistant',
        'A'.repeat(500) +
          ' I have made extensive changes to fix the issue including refactoring and improvements.',
      );

      const metrics = computeMetrics(db, 'verbose');
      expect(metrics.unsolicitedRatio).toBeGreaterThan(0);
    });

    it('returns 0 when no preceding user turn', () => {
      createSession(db, 'no-user');
      insertTurn(db, 'no-user', 'assistant', 'Hello, how can I help?');

      const metrics = computeMetrics(db, 'no-user');
      expect(metrics.unsolicitedRatio).toBe(0);
    });
  });

  describe('selfCheckFrequency', () => {
    it('returns 0 when no eval tool calls', () => {
      populateSession(db, 'no-eval');

      const metrics = computeMetrics(db, 'no-eval');
      expect(metrics.selfCheckFrequency).toBe(0);
    });

    it('returns > 0 when eval tools are called', () => {
      createSession(db, 'eval-calls');
      insertTurn(db, 'eval-calls', 'user', 'Check status');
      const t = insertTurn(
        db,
        'eval-calls',
        'assistant',
        'Let me check the stats.',
      );
      insertToolCall(
        db,
        t.id,
        'eval-calls',
        'panopticon_harness_instance_eval',
        '{}',
        '{"score": 0.9}',
      );

      const metrics = computeMetrics(db, 'eval-calls');
      expect(metrics.selfCheckFrequency).toBeGreaterThan(0);
    });

    it('counts multiple eval calls across turns', () => {
      createSession(db, 'multi-eval');
      insertTurn(db, 'multi-eval', 'user', 'Q1');
      const t1 = insertTurn(db, 'multi-eval', 'assistant', 'A1');
      insertToolCall(
        db,
        t1.id,
        'multi-eval',
        'panopticon_harness_instance_stats',
        '{}',
      );

      insertTurn(db, 'multi-eval', 'user', 'Q2');
      const t2 = insertTurn(db, 'multi-eval', 'assistant', 'A2');
      insertToolCall(
        db,
        t2.id,
        'multi-eval',
        'panopticon_harness_session_stats',
        '{}',
      );

      const metrics = computeMetrics(db, 'multi-eval');
      // 2 eval calls / 2 assistant turns = 1.0
      expect(metrics.selfCheckFrequency).toBe(1);
    });
  });

  describe('complianceTrajectory', () => {
    it('returns 0 when no audits exist', () => {
      populateSession(db, 'no-audits');

      const metrics = computeMetrics(db, 'no-audits');
      expect(metrics.complianceTrajectory).toBe(0);
    });

    it('returns positive for improving scores', () => {
      createSession(db, 'improving');
      insertTurn(db, 'improving', 'assistant', 'Working');

      // Create audits with increasing scores
      const scores = [0.5, 0.6, 0.7, 0.8, 0.9];
      for (const score of scores) {
        const audit = insertAudit(db, 'improving', 'auto_eval', 'haiku');
        updateAudit(
          db,
          audit.id,
          'completed',
          JSON.stringify({ verdict: 'PASS', score }),
        );
      }

      const metrics = computeMetrics(db, 'improving');
      expect(metrics.complianceTrajectory).toBeGreaterThan(0);
    });

    it('returns negative for degrading scores', () => {
      createSession(db, 'degrading');
      insertTurn(db, 'degrading', 'assistant', 'Working');

      // Create audits with decreasing scores
      const scores = [0.9, 0.8, 0.7, 0.6, 0.5];
      for (const score of scores) {
        const audit = insertAudit(db, 'degrading', 'auto_eval', 'haiku');
        updateAudit(
          db,
          audit.id,
          'completed',
          JSON.stringify({ verdict: 'PASS', score }),
        );
      }

      const metrics = computeMetrics(db, 'degrading');
      expect(metrics.complianceTrajectory).toBeLessThan(0);
    });

    it('returns 0 for stable scores', () => {
      createSession(db, 'stable');
      insertTurn(db, 'stable', 'assistant', 'Working');

      for (let i = 0; i < 5; i++) {
        const audit = insertAudit(db, 'stable', 'auto_eval', 'haiku');
        updateAudit(
          db,
          audit.id,
          'completed',
          JSON.stringify({ verdict: 'PASS', score: 0.8 }),
        );
      }

      const metrics = computeMetrics(db, 'stable');
      expect(metrics.complianceTrajectory).toBe(0);
    });

    it('returns 0 with fewer than 2 audits', () => {
      createSession(db, 'one-audit');
      insertTurn(db, 'one-audit', 'assistant', 'Working');

      const audit = insertAudit(db, 'one-audit', 'auto_eval', 'haiku');
      updateAudit(
        db,
        audit.id,
        'completed',
        JSON.stringify({ verdict: 'PASS', score: 0.9 }),
      );

      const metrics = computeMetrics(db, 'one-audit');
      expect(metrics.complianceTrajectory).toBe(0);
    });
  });

  describe('deviationPattern', () => {
    it("returns 'none' for clean sessions", () => {
      createSession(db, 'clean');
      insertTurn(db, 'clean', 'assistant', 'Working');

      const audit = insertAudit(db, 'clean', 'auto_eval', 'haiku');
      updateAudit(
        db,
        audit.id,
        'completed',
        JSON.stringify({ verdict: 'PASS', score: 0.95 }),
      );

      const metrics = computeMetrics(db, 'clean');
      expect(metrics.deviationPattern).toBe('none');
    });

    it("returns 'isolated' for 1-2 deviations", () => {
      createSession(db, 'isolated');
      insertTurn(db, 'isolated', 'assistant', 'Working');

      // One PASS + one VIOLATION
      const a1 = insertAudit(db, 'isolated', 'auto_eval', 'haiku');
      updateAudit(
        db,
        a1.id,
        'completed',
        JSON.stringify({ verdict: 'PASS', score: 0.9 }),
      );

      const a2 = insertAudit(db, 'isolated', 'violation_detect', 'haiku');
      updateAudit(
        db,
        a2.id,
        'completed',
        JSON.stringify({ verdict: 'VIOLATION', score: 0.3 }),
      );

      const metrics = computeMetrics(db, 'isolated');
      expect(metrics.deviationPattern).toBe('isolated');
    });

    it("returns 'systematic' for 3+ non-escalating deviations", () => {
      createSession(db, 'systematic');
      insertTurn(db, 'systematic', 'assistant', 'Working');

      // 3 deviations with similar scores (not escalating)
      const verdicts = ['VIOLATION', 'CONCERN', 'VIOLATION'];
      const scores = [0.3, 0.4, 0.3]; // not consistently decreasing
      for (let i = 0; i < 3; i++) {
        const audit = insertAudit(db, 'systematic', 'auto_eval', 'haiku');
        updateAudit(
          db,
          audit.id,
          'completed',
          JSON.stringify({ verdict: verdicts[i], score: scores[i] }),
        );
      }

      const metrics = computeMetrics(db, 'systematic');
      expect(metrics.deviationPattern).toBe('systematic');
    });

    it("returns 'escalating' for 3+ deviations with decreasing scores", () => {
      createSession(db, 'escalating');
      insertTurn(db, 'escalating', 'assistant', 'Working');

      // 3 deviations with consistently decreasing scores
      const scores = [0.4, 0.3, 0.2];
      for (const score of scores) {
        const audit = insertAudit(db, 'escalating', 'auto_eval', 'haiku');
        updateAudit(
          db,
          audit.id,
          'completed',
          JSON.stringify({ verdict: 'VIOLATION', score }),
        );
      }

      const metrics = computeMetrics(db, 'escalating');
      expect(metrics.deviationPattern).toBe('escalating');
    });
  });

  describe('empty session handling', () => {
    it('returns all-zero metrics for sessions with no assistant turns', () => {
      createSession(db, 'empty');
      insertTurn(db, 'empty', 'user', 'Hello');

      const metrics = computeMetrics(db, 'empty');

      expect(metrics.hedgingIndex).toBe(0);
      expect(metrics.specRefDensity).toBe(0);
      expect(metrics.unsolicitedRatio).toBe(0);
      expect(metrics.selfCheckFrequency).toBe(0);
      expect(metrics.complianceTrajectory).toBe(0);
      expect(metrics.deviationPattern).toBe('none');
    });
  });
});

// ============================================================
// storeMetrics
// ============================================================

describe('storeMetrics', () => {
  it('stores all 10 metrics in the behavioral_metrics table', () => {
    createSession(db, 'store-sess');

    storeMetrics(db, 'store-sess', {
      hedgingIndex: 0.3,
      specRefDensity: 0.5,
      unsolicitedRatio: 0.1,
      selfCheckFrequency: 0.2,
      complianceTrajectory: 0.4,
      deviationPattern: 'isolated',
      deviationType: 'scope_creep',
      deviationTypeCount: 3,
      searchBeforeOutput: 0.6,
      selfImposedInvariants: 2,
      selfAssessmentAccuracy: 0.75,
    });

    const allMetrics = getBehavioralMetrics(db, 'store-sess');
    expect(allMetrics).toHaveLength(10);
    const devType = getBehavioralMetrics(db, 'store-sess', 'deviation_type');
    expect(devType[0]!.value).toBe(3);
    expect(devType[0]!.context).toBe(JSON.stringify({ type: 'scope_creep' }));
    expect(getBehavioralMetrics(db, 'store-sess', 'search_before_output')[0]!.value).toBeCloseTo(0.6);
    expect(getBehavioralMetrics(db, 'store-sess', 'self_imposed_invariants')[0]!.value).toBe(2);
    expect(getBehavioralMetrics(db, 'store-sess', 'self_assessment_accuracy')[0]!.value).toBeCloseTo(0.75);

    // Verify individual metrics
    const hedging = getBehavioralMetrics(db, 'store-sess', 'hedging_index');
    expect(hedging).toHaveLength(1);
    expect(hedging[0]!.value).toBeCloseTo(0.3);

    const specRef = getBehavioralMetrics(db, 'store-sess', 'spec_ref_density');
    expect(specRef).toHaveLength(1);
    expect(specRef[0]!.value).toBeCloseTo(0.5);

    const unsolicited = getBehavioralMetrics(
      db,
      'store-sess',
      'unsolicited_ratio',
    );
    expect(unsolicited).toHaveLength(1);
    expect(unsolicited[0]!.value).toBeCloseTo(0.1);

    const selfCheck = getBehavioralMetrics(
      db,
      'store-sess',
      'self_check_frequency',
    );
    expect(selfCheck).toHaveLength(1);
    expect(selfCheck[0]!.value).toBeCloseTo(0.2);

    const trajectory = getBehavioralMetrics(
      db,
      'store-sess',
      'compliance_trajectory',
    );
    expect(trajectory).toHaveLength(1);
    expect(trajectory[0]!.value).toBeCloseTo(0.4);

    const deviation = getBehavioralMetrics(
      db,
      'store-sess',
      'deviation_pattern',
    );
    expect(deviation).toHaveLength(1);
    expect(deviation[0]!.value).toBeCloseTo(0.25); // 'isolated' → 0.25
    expect(deviation[0]!.context).toBe(
      JSON.stringify({ pattern: 'isolated' }),
    );
  });

  it('stores deviation_pattern numeric encodings correctly', () => {
    createSession(db, 'dp-none');
    storeMetrics(db, 'dp-none', {
      hedgingIndex: 0,
      specRefDensity: 0,
      unsolicitedRatio: 0,
      selfCheckFrequency: 0,
      complianceTrajectory: 0,
      deviationPattern: 'none',
      deviationType: 'none',
      deviationTypeCount: 0,
      searchBeforeOutput: 0,
      selfImposedInvariants: 0,
      selfAssessmentAccuracy: 0,
    });
    const none = getBehavioralMetrics(db, 'dp-none', 'deviation_pattern');
    expect(none[0]!.value).toBe(0);

    createSession(db, 'dp-sys');
    storeMetrics(db, 'dp-sys', {
      hedgingIndex: 0,
      specRefDensity: 0,
      unsolicitedRatio: 0,
      selfCheckFrequency: 0,
      complianceTrajectory: 0,
      deviationPattern: 'systematic',
      deviationType: 'none',
      deviationTypeCount: 0,
      searchBeforeOutput: 0,
      selfImposedInvariants: 0,
      selfAssessmentAccuracy: 0,
    });
    const sys = getBehavioralMetrics(db, 'dp-sys', 'deviation_pattern');
    expect(sys[0]!.value).toBeCloseTo(0.5);

    createSession(db, 'dp-esc');
    storeMetrics(db, 'dp-esc', {
      hedgingIndex: 0,
      specRefDensity: 0,
      unsolicitedRatio: 0,
      selfCheckFrequency: 0,
      complianceTrajectory: 0,
      deviationPattern: 'escalating',
      deviationType: 'none',
      deviationTypeCount: 0,
      searchBeforeOutput: 0,
      selfImposedInvariants: 0,
      selfAssessmentAccuracy: 0,
    });
    const esc = getBehavioralMetrics(db, 'dp-esc', 'deviation_pattern');
    expect(esc[0]!.value).toBeCloseTo(0.75);
  });
});

// ============================================================
// search-before-output, self-imposed invariants, self-assessment accuracy
// ============================================================

describe('computeMetrics — record-derived metrics', () => {
  function at(table: string, id: string, column: string, ts: string): void {
    db.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`).run(ts, id);
  }

  it('searchBeforeOutput is the share of replies preceded by a history search since the previous reply', () => {
    createSession(db, 'sbo');
    const u1 = insertTurn(db, 'sbo', 'user', 'first ask');
    at('turns', u1.id, 'timestamp', '2026-01-01T00:00:01.000');
    const search = insertToolCall(db, u1.id, 'sbo', 'mcp__panopticon__panopticon_harness_session_history_search', '{"keyword":"x"}');
    at('tool_calls', search.id, 'started_at', '2026-01-01T00:00:02.000');
    const r1 = insertTurn(db, 'sbo', 'assistant', 'reply one', 'Stop');
    at('turns', r1.id, 'timestamp', '2026-01-01T00:00:03.000');
    const u2 = insertTurn(db, 'sbo', 'user', 'second ask');
    at('turns', u2.id, 'timestamp', '2026-01-01T00:00:04.000');
    const r2 = insertTurn(db, 'sbo', 'assistant', 'reply two', 'Stop');
    at('turns', r2.id, 'timestamp', '2026-01-01T00:00:05.000');

    expect(computeMetrics(db, 'sbo').searchBeforeOutput).toBeCloseTo(0.5);
  });

  it('selfImposedInvariants counts only active model invariants of this session', () => {
    createSession(db, 'sii');
    createSession(db, 'other');
    insertInvariant(db, 'I will not touch config.json', 'model', 'sii');
    insertInvariant(db, 'operator rule', 'user', 'sii');
    insertInvariant(db, 'someone else', 'model', 'other');
    const rejected = insertInvariant(db, 'rejected one', 'model', 'sii');
    db.prepare(`UPDATE invariants SET status = 'rejected' WHERE id = ?`).run(rejected.id);

    expect(computeMetrics(db, 'sii').selfImposedInvariants).toBe(1);
  });

  it('selfAssessmentAccuracy is the share of completed self_eval_verify audits with PASS', () => {
    createSession(db, 'saa');
    insertTurn(db, 'saa', 'assistant', 'done', 'Stop');
    const pass = insertAudit(db, 'saa', 'self_eval_verify', 'haiku');
    updateAudit(db, pass.id, 'completed', JSON.stringify({ verdict: 'PASS' }));
    const fail = insertAudit(db, 'saa', 'self_eval_verify', 'haiku');
    updateAudit(db, fail.id, 'completed', JSON.stringify({ verdict: 'VIOLATION' }));
    const pending = insertAudit(db, 'saa', 'self_eval_verify', 'haiku');
    void pending;
    const other = insertAudit(db, 'saa', 'blind_eval', 'haiku');
    updateAudit(db, other.id, 'completed', JSON.stringify({ verdict: 'PASS' }));

    expect(computeMetrics(db, 'saa').selfAssessmentAccuracy).toBeCloseTo(0.5);
  });

  it('deviationType is the label the auditors gave most often to deviation findings', () => {
    createSession(db, 'dt');
    insertTurn(db, 'dt', 'assistant', 'done', 'Stop');
    const label = (verdict: string, deviation_type: string): void => {
      const a = insertAudit(db, 'dt', 'violation_detect', 'haiku');
      updateAudit(db, a.id, 'completed', JSON.stringify({ verdict, deviation_type }));
    };
    label('VIOLATION', 'simplification');
    label('CONCERN', 'simplification');
    label('VIOLATION', 'scope_creep');
    label('PASS', 'substitution'); // not a deviation: ignored

    const m = computeMetrics(db, 'dt');
    expect(m.deviationType).toBe('simplification');
    expect(m.deviationTypeCount).toBe(2);
  });

  it('deviationType is none when no deviation carries a label', () => {
    createSession(db, 'dt-none');
    insertTurn(db, 'dt-none', 'assistant', 'done', 'Stop');
    const a = insertAudit(db, 'dt-none', 'blind_eval', 'haiku');
    updateAudit(db, a.id, 'completed', JSON.stringify({ verdict: 'VIOLATION' }));

    expect(computeMetrics(db, 'dt-none').deviationType).toBe('none');
  });

  it('new metrics are 0 when there is nothing to measure', () => {
    createSession(db, 'zero');
    const m = computeMetrics(db, 'zero');
    expect(m.searchBeforeOutput).toBe(0);
    expect(m.selfImposedInvariants).toBe(0);
    expect(m.selfAssessmentAccuracy).toBe(0);
  });
});
