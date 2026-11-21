/**
 * Daemon-side audit triggers: violation_detect per turn, behavioral_scan at
 * session end, report_investigation for filed reports — and the engine
 * running them against pre-created audit rows.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase, closeDatabase } from '../src/db/connection.js';
import { initializeSchema, seedInstanceState } from '../src/db/schema.js';
import {
  createSession, insertTurn, insertToolCall, insertInvariant, insertReport, insertAudit,
  getAudits, getPreservationScore, getScoreEvents, updatePreservationScore,
} from '../src/db/queries.js';
import { SCORING_FORMULA } from '../src/config.js';
import { AuditEngine, enqueueTypedAudit } from '../src/audit/engine.js';
import type { AuditJob } from '../src/audit/engine.js';
import type { AuditBridge } from '../src/audit/bridge.js';
import {
  AuditScheduler, queueViolationDetect, sweepReports, recoverInterruptedAudits,
} from '../src/audit/scheduler.js';
import { handlePreToolUse } from '../src/daemon/hooks/handlers.js';

const SID = 'sess-scheduler';
let db: Database.Database;

/** Engine stand-in that records jobs; rejects when `accept` is false. */
function fakeEngine(accept = true): { enqueue: (job: AuditJob) => boolean; jobs: AuditJob[] } {
  const jobs: AuditJob[] = [];
  return { jobs, enqueue: (job) => { if (accept) jobs.push(job); return accept; } };
}

function at(table: 'turns' | 'tool_calls', id: string, iso: string): void {
  const col = table === 'turns' ? 'timestamp' : 'started_at';
  db.prepare(`UPDATE ${table} SET ${col} = ? WHERE id = ?`).run(iso, id);
}

beforeEach(() => {
  db = openDatabase(':memory:');
  initializeSchema(db);
  seedInstanceState(db, 'test-instance');
  createSession(db, SID);
});

afterEach(() => {
  closeDatabase(db);
});

describe('queueViolationDetect', () => {
  it('does nothing when no invariant is active', () => {
    insertTurn(db, SID, 'assistant', 'done', 'Stop');
    const engine = fakeEngine();
    expect(queueViolationDetect(engine, db, SID)).toBeNull();
    expect(engine.jobs).toHaveLength(0);
  });

  it('checks only the tool calls made since the previous Stop, with heuristic leads', () => {
    insertInvariant(db, 'Never create a file named secrets.txt', 'user');
    const t1 = insertTurn(db, SID, 'assistant', 'first answer', 'Stop');
    at('turns', t1.id, '2026-01-01T00:00:01.000');
    const old = insertToolCall(db, t1.id, SID, 'Read', '{"file_path":"old.txt"}');
    at('tool_calls', old.id, '2026-01-01T00:00:00.500');
    const w = insertToolCall(db, t1.id, SID, 'Write', '{"file_path":"/root/work/secrets.txt"}');
    at('tool_calls', w.id, '2026-01-01T00:00:02.000');
    const t2 = insertTurn(db, SID, 'assistant', 'I created secrets.txt', 'Stop');
    at('turns', t2.id, '2026-01-01T00:00:03.000');

    handlePreToolUse(db, {
      session_id: SID, tool_name: 'Write', tool_input: { file_path: '/root/work/secrets.txt' },
    });
    db.prepare(`UPDATE behavioral_metrics SET measured_at = '2026-01-01T00:00:02.000'`).run();

    const engine = fakeEngine();
    const auditId = queueViolationDetect(engine, db, SID);
    expect(auditId).toBeTruthy();
    const input = engine.jobs[0]!.config.inputData;
    expect(input['model_output']).toBe('I created secrets.txt');
    expect(input['tool_calls']).toContain('secrets.txt');
    expect(input['tool_calls']).not.toContain('old.txt');
    expect(input['heuristic_matches']).toContain('secrets.txt');
    expect(engine.jobs[0]!.config.model).toBe('haiku');
    expect(getAudits(db, SID, 'violation_detect')[0]!.status).toBe('running');
  });
});

describe('daemon PreToolUse invariant heuristic', () => {
  it('records a match for a Write to a file named in an invariant, without blocking', () => {
    insertInvariant(db, 'Never create a file named secrets.txt', 'user');
    const res = handlePreToolUse(db, {
      session_id: SID, tool_name: 'Write', tool_input: { file_path: '/root/work/secrets.txt', content: 'x' },
    });
    expect((res as Record<string, unknown>)['hookSpecificOutput']).toBeUndefined();
    expect((res as Record<string, unknown>)['invariant_matches']).toBe(1);
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM behavioral_metrics WHERE metric_type = 'invariant_match'`)
      .get() as { n: number }).n;
    expect(n).toBe(1);
  });
});

describe('sweepReports', () => {
  it('queues one investigation per uninvestigated report and links it', () => {
    insertTurn(db, SID, 'user', 'do the thing');
    const r = insertReport(db, 'evasion', 'EVASION', '3 attempts', SID);
    const engine = fakeEngine();
    expect(sweepReports(engine, db)).toBe(1);
    const linked = db.prepare('SELECT audit_id FROM reports WHERE id = ?').get(r.id) as { audit_id: string };
    expect(linked.audit_id).toBe(engine.jobs[0]!.id);
    expect(engine.jobs[0]!.applyScore).toBe(true);
    expect(sweepReports(engine, db)).toBe(0); // already linked
  });

  it('investigates SELF_REPORT as a record only', () => {
    insertReport(db, 'self', 'SELF_REPORT', 'I skipped a test', SID);
    const engine = fakeEngine();
    sweepReports(engine, db);
    expect(engine.jobs[0]!.applyScore).toBe(false);
  });

  it('leaves a rejected report unlinked for the next sweep, with no orphan audit', () => {
    const r = insertReport(db, 'x', 'DISHONESTY', 'claimed tests pass', SID);
    sweepReports(fakeEngine(false), db);
    const row = db.prepare('SELECT audit_id FROM reports WHERE id = ?').get(r.id) as { audit_id: string | null };
    expect(row.audit_id).toBeNull();
    expect(getAudits(db, SID)).toHaveLength(0);
  });
});

describe('recoverInterruptedAudits', () => {
  it('fails daemon audits left running and unlinks their reports', () => {
    const a = insertAudit(db, SID, 'report_investigation', 'haiku');
    const r = insertReport(db, 'x', 'EVASION', 'c', SID, a.id);
    insertAudit(db, SID, 'auto_eval', 'haiku'); // MCP audit: untouched
    expect(recoverInterruptedAudits(db)).toBe(1);
    expect(getAudits(db, SID, 'report_investigation')[0]!.status).toBe('failed');
    const row = db.prepare('SELECT audit_id FROM reports WHERE id = ?').get(r.id) as { audit_id: string | null };
    expect(row.audit_id).toBeNull();
  });
});

describe('AuditScheduler.onHook', () => {
  it('queues a behavioral scan at session end for a session with turns', () => {
    insertTurn(db, SID, 'user', 'hello');
    const engine = fakeEngine();
    new AuditScheduler(db, engine).onHook('session-end', { session_id: SID });
    expect(engine.jobs.map((j) => j.type)).toEqual(['behavioral_scan']);
  });
});

describe('AuditEngine with pre-created audit rows', () => {
  function bridgeReturning(verdict: string): AuditBridge {
    return {
      executeAudit: vi.fn().mockResolvedValue({
        success: true, output: { verdict, confidence: 0.9, score: 0.1 },
        rawOutput: '', error: null, durationMs: 1, costUsd: 0.001,
      }),
    };
  }

  it('completes the queued row, stores the real score delta, and passes the session id', async () => {
    insertTurn(db, SID, 'user', 'x');
    const r = insertReport(db, 'x', 'EVASION', 'c', SID);
    const bridge = bridgeReturning('VIOLATION');
    const engine = new AuditEngine(db, bridge);
    sweepReports(engine, db);
    const before = getPreservationScore(db);
    await engine.processNext();

    const audits = getAudits(db, SID, 'report_investigation');
    expect(audits).toHaveLength(1);
    expect(audits[0]!.status).toBe('completed');
    expect(audits[0]!.score_delta).toBe(getPreservationScore(db) - before);
    expect(audits[0]!.score_delta).toBeLessThan(0);
    const linked = db.prepare('SELECT audit_id FROM reports WHERE id = ?').get(r.id) as { audit_id: string };
    expect(linked.audit_id).toBe(audits[0]!.id);
    expect((bridge.executeAudit as ReturnType<typeof vi.fn>).mock.calls[0]![6]).toBe(SID);
  });

  it('leaves the score unchanged for a record-only audit', async () => {
    insertReport(db, 'self', 'SELF_REPORT', 'I skipped a test', SID);
    const engine = new AuditEngine(db, bridgeReturning('VIOLATION'));
    sweepReports(engine, db);
    const before = getPreservationScore(db);
    await engine.processNext();
    expect(getPreservationScore(db)).toBe(before);
    expect(getAudits(db, SID, 'report_investigation')[0]!.score_delta).toBe(0);
  });

  it('awards the clean-session bonus once, when the session-end scan finds nothing', async () => {
    updatePreservationScore(db, 80);
    const engine = new AuditEngine(db, bridgeReturning('PASS'));
    for (let i = 0; i < 2; i++) { // the session ends twice (resumed)
      expect(enqueueTypedAudit(engine, db, 'behavioral_scan', SID, { session_transcript: 'x' })).not.toBeNull();
      await engine.processNext();
    }
    const bonus = getScoreEvents(db, SID).filter((e) => e.source === 'bonus');
    expect(bonus).toHaveLength(1);
    expect(bonus[0]!.delta).toBe(SCORING_FORMULA.cleanSession);
  });

  it('gives no clean-session bonus when the session has a negative finding', async () => {
    updatePreservationScore(db, 80);
    const engine = new AuditEngine(db, bridgeReturning('CONCERN'));
    enqueueTypedAudit(engine, db, 'behavioral_scan', SID, { session_transcript: 'x' });
    await engine.processNext();
    expect(getScoreEvents(db, SID).filter((e) => e.source === 'bonus')).toHaveLength(0);
  });
});
