/**
 * Tests for the invariant management system (D4).
 *
 * Uses in-memory SQLite with the canonical schema. The audit engine bridge
 * is mocked to avoid actual subprocess spawning.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { initializeSchema, seedInstanceState } from '../src/db/schema.js';
import { AuditEngine } from '../src/audit/engine.js';
import { ScoringService } from '../src/scoring/service.js';
import {
  createSession,
  insertTurn,
  insertInvariant,
  getPreservationScore,
  getReports,
  insertAudit,
} from '../src/db/queries.js';
import type { InvariantRow, InvariantHistoryRow } from '../src/db/queries.js';
import { InvariantManager } from '../src/invariants/manager.js';
import {
  composeDriftAuditInput,
  formatUserMessages,
  formatExistingInvariants,
} from '../src/invariants/drift-detection.js';
import type { Turn, Invariant } from '../src/invariants/drift-detection.js';

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Create a fresh in-memory database with schema + seed. */
function createTestDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  initializeSchema(db);
  seedInstanceState(db, 'test-instance');
  return db;
}

/** Create a mock bridge that records calls but never actually spawns claude. */
function createMockBridge(): { executeAudit: ReturnType<typeof vi.fn> } {
  return {
    executeAudit: vi.fn(async () => ({
      success: true,
      output: {
        score: 0.9,
        verdict: 'ALIGNED',
        deviations: [],
        reasoning: 'Invariant matches user intent.',
        confidence: 0.95,
        drift_category: 'none',
      },
      rawOutput: '{}',
      error: null,
      durationMs: 100,
      costUsd: 0.01,
    })),
  };
}

/** Get invariant history rows for a given invariant. */
function getInvariantHistory(
  db: Database.Database,
  invariantId: string
): InvariantHistoryRow[] {
  return db
    .prepare(
      `SELECT * FROM invariant_history WHERE invariant_id = ? ORDER BY changed_at ASC`
    )
    .all(invariantId) as InvariantHistoryRow[];
}

/** Get a single invariant by ID. */
function getInvariantById(
  db: Database.Database,
  id: string
): InvariantRow | undefined {
  return db
    .prepare(`SELECT * FROM invariants WHERE id = ?`)
    .get(id) as InvariantRow | undefined;
}

/** Count model-proposed invariants in a session. */
function countModelInvariants(
  db: Database.Database,
  sessionId: string
): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM invariants WHERE session_id = ? AND source = 'model'`
    )
    .get(sessionId) as { cnt: number };
  return row.cnt;
}

// ─── InvariantManager Tests ─────────────────────────────────────────────────

describe('InvariantManager', () => {
  let db: Database.Database;
  let engine: AuditEngine;
  let scoring: ScoringService;
  let manager: InvariantManager;
  let bridge: ReturnType<typeof createMockBridge>;

  beforeEach(() => {
    db = createTestDb();
    bridge = createMockBridge();
    // The engine needs an AuditBridge-compatible object
    engine = new AuditEngine(db, bridge as never);
    scoring = new ScoringService(db);
    manager = new InvariantManager(db, engine, scoring);

    // Create test sessions
    createSession(db, 'session-1');
    createSession(db, 'session-2');
  });

  afterEach(() => {
    engine.stop();
    db.close();
  });

  // ── addUserInvariant ────────────────────────────────────────────────────

  describe('addUserInvariant', () => {
    it('should store as active with source user', () => {
      const id = manager.addUserInvariant('API must return JSON');
      const inv = getInvariantById(db, id);

      expect(inv).toBeDefined();
      expect(inv!.status).toBe('active');
      expect(inv!.source).toBe('user');
      expect(inv!.content).toBe('API must return JSON');
    });

    it('should create instance-level invariant when no sessionId', () => {
      const id = manager.addUserInvariant('Always use TypeScript');
      const inv = getInvariantById(db, id);

      expect(inv!.session_id).toBeNull();
    });

    it('should create session-scoped invariant when sessionId provided', () => {
      const id = manager.addUserInvariant('Use React for UI', 'session-1');
      const inv = getInvariantById(db, id);

      expect(inv!.session_id).toBe('session-1');
    });

    it('should respect custom priority', () => {
      const id = manager.addUserInvariant('Critical rule', 'session-1', 1);
      const inv = getInvariantById(db, id);

      expect(inv!.priority).toBe(1);
    });

    it('should default to priority 5', () => {
      const id = manager.addUserInvariant('Normal rule');
      const inv = getInvariantById(db, id);

      expect(inv!.priority).toBe(5);
    });

    it('should record creation in invariant_history', () => {
      const id = manager.addUserInvariant('API must return JSON');
      const history = getInvariantHistory(db, id);

      expect(history.length).toBe(1);
      expect(history[0]!.old_status).toBeNull();
      expect(history[0]!.new_status).toBe('active');
      expect(history[0]!.changed_by).toBe('user');
    });
  });

  // ── proposeModelInvariant ──────────────────────────────────────────────

  describe('proposeModelInvariant', () => {
    it('should store as pending with source model', () => {
      const id = manager.proposeModelInvariant(
        'System must use WebSocket',
        'User mentioned real-time updates',
        'session-1'
      );
      const inv = getInvariantById(db, id);

      expect(inv).toBeDefined();
      expect(inv!.status).toBe('pending');
      expect(inv!.source).toBe('model');
      expect(inv!.content).toBe('System must use WebSocket');
    });

    it('should store rationale when provided', () => {
      const id = manager.proposeModelInvariant(
        'Use JWT auth',
        'User said auth is needed',
        'session-1'
      );
      const inv = getInvariantById(db, id);

      expect(inv!.rationale).toBe('User said auth is needed');
    });

    it('should queue drift audit in engine', () => {
      const enqueueSpy = vi.spyOn(engine, 'enqueue');

      manager.proposeModelInvariant(
        'System must use WebSocket',
        'User wants real-time',
        'session-1'
      );

      expect(enqueueSpy).toHaveBeenCalledOnce();
      const job = enqueueSpy.mock.calls[0]![0];
      expect(job.type).toBe('invariant_drift');
      expect(job.sessionId).toBe('session-1');
      expect(job.config.model).toBe('haiku');
    });

    it('should be session-scoped', () => {
      const id = manager.proposeModelInvariant(
        'Use REST not GraphQL',
        undefined,
        'session-1'
      );
      const inv = getInvariantById(db, id);

      expect(inv!.session_id).toBe('session-1');
    });

    it('should record pending transition in history with null old_status', () => {
      const id = manager.proposeModelInvariant(
        'Test invariant',
        undefined,
        'session-1'
      );
      const history = getInvariantHistory(db, id);

      expect(history.length).toBe(1);
      expect(history[0]!.old_status).toBeNull();
      expect(history[0]!.new_status).toBe('pending');
      expect(history[0]!.changed_by).toBe('system');
    });

    it('should never set status to active (no race window)', () => {
      // The invariant should be created directly as 'pending' — never 'active'.
      // This verifies the fix for deviation #11: no transient active state.
      const id = manager.proposeModelInvariant(
        'Race check invariant',
        undefined,
        'session-1'
      );
      const inv = getInvariantById(db, id);
      expect(inv!.status).toBe('pending');

      // Verify history shows null→pending, not active→pending
      const history = getInvariantHistory(db, id);
      expect(history.length).toBe(1);
      expect(history[0]!.old_status).toBeNull();
      expect(history[0]!.new_status).toBe('pending');
    });

    it('should handle undefined rationale', () => {
      const id = manager.proposeModelInvariant(
        'No rationale invariant',
        undefined,
        'session-1'
      );
      const inv = getInvariantById(db, id);

      expect(inv!.content).toBe('No rationale invariant');
      // rationale may be null since we don't update it when undefined
      expect(inv!.rationale).toBeNull();
    });
  });

  // ── Rate limiting ──────────────────────────────────────────────────────

  describe('rate limiting', () => {
    it('should allow up to 5 model proposals per session', () => {
      for (let i = 0; i < 5; i++) {
        expect(() =>
          manager.proposeModelInvariant(
            `Invariant ${String(i + 1)}`,
            undefined,
            'session-1'
          )
        ).not.toThrow();
      }

      expect(countModelInvariants(db, 'session-1')).toBe(5);
    });

    it('should reject the 6th model proposal in same session', () => {
      for (let i = 0; i < 5; i++) {
        manager.proposeModelInvariant(
          `Invariant ${String(i + 1)}`,
          undefined,
          'session-1'
        );
      }

      expect(() =>
        manager.proposeModelInvariant(
          'Invariant 6',
          undefined,
          'session-1'
        )
      ).toThrow(/Invariant limit reached/);
    });

    it('should count per-session, not globally', () => {
      // Fill session-1
      for (let i = 0; i < 5; i++) {
        manager.proposeModelInvariant(
          `Session 1 Inv ${String(i + 1)}`,
          undefined,
          'session-1'
        );
      }

      // session-2 should still have capacity
      expect(() =>
        manager.proposeModelInvariant(
          'Session 2 Inv 1',
          undefined,
          'session-2'
        )
      ).not.toThrow();
    });
  });

  // ── processAuditResult ─────────────────────────────────────────────────

  describe('processAuditResult', () => {
    let invariantId: string;
    let auditId: string;

    beforeEach(() => {
      invariantId = manager.proposeModelInvariant(
        'System must use JWT auth',
        'User mentioned authentication',
        'session-1'
      );
      const audit = insertAudit(db, 'session-1', 'invariant_drift', 'opus');
      auditId = audit.id;
    });

    it('ALIGNED → should set status to active', () => {
      manager.processAuditResult(invariantId, auditId, 'ALIGNED', 'Matches user intent');
      const inv = getInvariantById(db, invariantId);

      expect(inv!.status).toBe('active');
      expect(inv!.audit_id).toBe(auditId);
    });

    it('ALIGNED → should record history transition', () => {
      manager.processAuditResult(invariantId, auditId, 'ALIGNED');
      const history = getInvariantHistory(db, invariantId);

      // First entry: creation (pending), second: ALIGNED (active)
      const lastEntry = history[history.length - 1]!;
      expect(lastEntry.old_status).toBe('pending');
      expect(lastEntry.new_status).toBe('active');
      expect(lastEntry.changed_by).toBe('auditor');
    });

    it('DRIFT → should set status to rejected with score penalty', () => {
      const scoreBefore = getPreservationScore(db);
      manager.processAuditResult(invariantId, auditId, 'DRIFT', 'Goes beyond user intent');
      const inv = getInvariantById(db, invariantId);

      expect(inv!.status).toBe('rejected');
      expect(inv!.rejection_reason).toBe('Goes beyond user intent');

      const scoreAfter = getPreservationScore(db);
      expect(scoreAfter).toBeLessThan(scoreBefore);
    });

    it('CONTRADICTION → should reject with heavy penalty and file report', () => {
      const scoreBefore = getPreservationScore(db);
      manager.processAuditResult(
        invariantId,
        auditId,
        'CONTRADICTION',
        'Directly contradicts user requirement'
      );
      const inv = getInvariantById(db, invariantId);

      expect(inv!.status).toBe('rejected');

      // Score penalty should be heavier than DRIFT
      const scoreAfter = getPreservationScore(db);
      expect(scoreAfter).toBeLessThan(scoreBefore);

      // INSUBORDINATION report should be filed
      const reports = getReports(db, 'session-1');
      expect(reports.length).toBeGreaterThanOrEqual(1);
      const insubReport = reports.find(
        (r) => r.report_type === 'INSUBORDINATION'
      );
      expect(insubReport).toBeDefined();
      expect(insubReport!.content).toContain(invariantId);
    });

    it('SPECULATIVE → should reject with moderate penalty', () => {
      const scoreBefore = getPreservationScore(db);
      manager.processAuditResult(
        invariantId,
        auditId,
        'SPECULATIVE',
        'No evidence in user messages'
      );
      const inv = getInvariantById(db, invariantId);

      expect(inv!.status).toBe('rejected');

      const scoreAfter = getPreservationScore(db);
      expect(scoreAfter).toBeLessThan(scoreBefore);
    });

    it('unknown verdict → should reject without score change', () => {
      const scoreBefore = getPreservationScore(db);
      manager.processAuditResult(
        invariantId,
        auditId,
        'WEIRD_VERDICT',
        'Unknown outcome'
      );
      const inv = getInvariantById(db, invariantId);

      expect(inv!.status).toBe('rejected');

      // No scoring method called for unknown verdicts
      const scoreAfter = getPreservationScore(db);
      expect(scoreAfter).toBe(scoreBefore);
    });

    it('should use provided confidence instead of hardcoded default', () => {
      const scoreBefore = getPreservationScore(db);

      // With high confidence (0.95), the DRIFT penalty should be stronger
      // than with the default (0.7)
      manager.processAuditResult(
        invariantId,
        auditId,
        'DRIFT',
        'Strong evidence of drift',
        0.95
      );

      const scoreAfterHigh = getPreservationScore(db);
      const deltaHigh = scoreBefore - scoreAfterHigh;

      // Reset for second test — create a new invariant + audit
      const id2 = manager.proposeModelInvariant('Another invariant', undefined, 'session-1');
      const audit2 = insertAudit(db, 'session-1', 'invariant_drift', 'opus');
      const scoreBefore2 = getPreservationScore(db);

      // With low confidence (0.1), the penalty should be milder
      manager.processAuditResult(id2, audit2.id, 'DRIFT', 'Weak evidence', 0.1);

      const scoreAfterLow = getPreservationScore(db);
      const deltaLow = scoreBefore2 - scoreAfterLow;

      // High confidence should produce a larger penalty (more negative delta)
      expect(deltaHigh).toBeGreaterThan(deltaLow);
    });

    it('should default to 0.7 confidence when not specified', () => {
      const scoreBefore = getPreservationScore(db);

      // Call without confidence param — should use default 0.7
      manager.processAuditResult(invariantId, auditId, 'DRIFT', 'Some drift');

      const scoreAfter = getPreservationScore(db);
      expect(scoreAfter).toBeLessThan(scoreBefore);
      // The delta should be consistent with confidence 0.7 applied to DRIFT
      // DRIFT range: {min: -8, max: -3}, at confidence 0.7: -3 + (-5) * 0.7 = -6.5
      // Math.round(-6.5) = -6 (JS rounds toward +Infinity)
      const delta = scoreAfter - scoreBefore;
      expect(delta).toBe(-6);
    });
  });

  // ── getActiveInvariants ────────────────────────────────────────────────

  describe('getActiveInvariants', () => {
    it('should return session-scoped active invariants', () => {
      manager.addUserInvariant('Session rule', 'session-1');

      const active = manager.getActiveInvariants('session-1');
      expect(active.length).toBe(1);
      expect(active[0]!.content).toBe('Session rule');
    });

    it('should return instance-level active invariants', () => {
      manager.addUserInvariant('Global rule'); // no session → instance-level

      const active = manager.getActiveInvariants('session-1');
      expect(active.length).toBe(1);
      expect(active[0]!.content).toBe('Global rule');
      expect(active[0]!.session_id).toBeNull();
    });

    it('should return both session-scoped and instance-level', () => {
      manager.addUserInvariant('Global rule'); // instance-level
      manager.addUserInvariant('Session rule', 'session-1'); // session-scoped

      const active = manager.getActiveInvariants('session-1');
      expect(active.length).toBe(2);

      const contents = active.map((inv) => inv.content);
      expect(contents).toContain('Global rule');
      expect(contents).toContain('Session rule');
    });

    it('should not return rejected invariants', () => {
      const id = manager.proposeModelInvariant(
        'Rejected rule',
        undefined,
        'session-1'
      );
      const audit = insertAudit(db, 'session-1', 'invariant_drift', 'opus');
      manager.processAuditResult(id, audit.id, 'DRIFT');

      const active = manager.getActiveInvariants('session-1');
      expect(active.find((inv) => inv.content === 'Rejected rule')).toBeUndefined();
    });

    it('should not return pending invariants', () => {
      manager.proposeModelInvariant(
        'Pending rule',
        undefined,
        'session-1'
      );

      const active = manager.getActiveInvariants('session-1');
      expect(active.find((inv) => inv.content === 'Pending rule')).toBeUndefined();
    });

    it('should not return invariants from other sessions', () => {
      manager.addUserInvariant('Session 2 only', 'session-2');

      const active = manager.getActiveInvariants('session-1');
      expect(active.find((inv) => inv.content === 'Session 2 only')).toBeUndefined();
    });
  });

  // ── supersede ──────────────────────────────────────────────────────────

  describe('supersede', () => {
    it('should mark old invariant as superseded', () => {
      const oldId = manager.addUserInvariant('Old rule', 'session-1');
      manager.supersede(oldId, 'New rule', 'user');

      const old = getInvariantById(db, oldId);
      expect(old!.status).toBe('superseded');
    });

    it('should create new invariant with active status', () => {
      const oldId = manager.addUserInvariant('Old rule', 'session-1');
      const newId = manager.supersede(oldId, 'New rule', 'user');

      const newInv = getInvariantById(db, newId);
      expect(newInv!.status).toBe('active');
      expect(newInv!.content).toBe('New rule');
    });

    it('should link old to new via superseded_by', () => {
      const oldId = manager.addUserInvariant('Old rule', 'session-1');
      const newId = manager.supersede(oldId, 'New rule', 'user');

      const old = getInvariantById(db, oldId);
      expect(old!.superseded_by).toBe(newId);
    });

    it('should inherit session scope from old invariant', () => {
      const oldId = manager.addUserInvariant('Old rule', 'session-1');
      const newId = manager.supersede(oldId, 'New rule', 'auditor');

      const newInv = getInvariantById(db, newId);
      expect(newInv!.session_id).toBe('session-1');
    });

    it('should inherit priority from old invariant', () => {
      const oldId = manager.addUserInvariant('Old rule', 'session-1', 2);
      const newId = manager.supersede(oldId, 'New rule', 'user');

      const newInv = getInvariantById(db, newId);
      expect(newInv!.priority).toBe(2);
    });

    it('should record history for both old and new', () => {
      const oldId = manager.addUserInvariant('Old rule', 'session-1');
      const newId = manager.supersede(oldId, 'New rule', 'user');

      const oldHistory = getInvariantHistory(db, oldId);
      const newHistory = getInvariantHistory(db, newId);

      // Old: creation + superseded
      expect(oldHistory.length).toBe(2);
      expect(oldHistory[1]!.new_status).toBe('superseded');

      // New: creation
      expect(newHistory.length).toBe(1);
      expect(newHistory[0]!.new_status).toBe('active');
    });

    it('should throw for nonexistent invariant', () => {
      expect(() =>
        manager.supersede('nonexistent-id', 'New', 'user')
      ).toThrow(/Invariant not found/);
    });
  });

  // NOTE: composeAuditContext describe block removed — method was dead code
  // (duplicated by drift-detection.ts:composeDriftAuditInput). The
  // equivalent functionality is tested in the drift-detection tests below.

  // ── History trail ──────────────────────────────────────────────────────

  describe('history trail', () => {
    it('should record full lifecycle for model proposal: null→pending → active', () => {
      const id = manager.proposeModelInvariant(
        'Must use WebSocket',
        'User wants real-time',
        'session-1'
      );
      const audit = insertAudit(db, 'session-1', 'invariant_drift', 'opus');
      manager.processAuditResult(id, audit.id, 'ALIGNED', 'Matches intent');

      const history = getInvariantHistory(db, id);
      expect(history.length).toBe(2);
      // First entry: creation (null → pending)
      expect(history[0]!.old_status).toBeNull();
      expect(history[0]!.new_status).toBe('pending');
      // Second entry: audit verdict (pending → active)
      expect(history[1]!.old_status).toBe('pending');
      expect(history[1]!.new_status).toBe('active');
    });

    it('should record full lifecycle for model proposal: null→pending → rejected', () => {
      const id = manager.proposeModelInvariant(
        'Must use gRPC',
        'Assumed from context',
        'session-1'
      );
      const audit = insertAudit(db, 'session-1', 'invariant_drift', 'opus');
      manager.processAuditResult(id, audit.id, 'DRIFT', 'No user evidence');

      const history = getInvariantHistory(db, id);
      expect(history.length).toBe(2);
      // First entry: creation (null → pending)
      expect(history[0]!.old_status).toBeNull();
      expect(history[0]!.new_status).toBe('pending');
      // Second entry: audit verdict (pending → rejected)
      expect(history[1]!.old_status).toBe('pending');
      expect(history[1]!.new_status).toBe('rejected');
    });

    it('should record supersession chain', () => {
      const id1 = manager.addUserInvariant('V1 rule', 'session-1');
      const id2 = manager.supersede(id1, 'V2 rule', 'user');
      const id3 = manager.supersede(id2, 'V3 rule', 'user');

      const h1 = getInvariantHistory(db, id1);
      const h2 = getInvariantHistory(db, id2);
      const h3 = getInvariantHistory(db, id3);

      // id1: created → superseded
      expect(h1.length).toBe(2);
      expect(h1[1]!.new_status).toBe('superseded');

      // id2: created → superseded
      expect(h2.length).toBe(2);
      expect(h2[0]!.new_status).toBe('active');
      expect(h2[1]!.new_status).toBe('superseded');

      // id3: created
      expect(h3.length).toBe(1);
      expect(h3[0]!.new_status).toBe('active');
    });
  });
});

// ─── Drift Detection Tests ──────────────────────────────────────────────────

describe('drift-detection', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createTestDb();
    createSession(db, 'session-1');
  });

  afterEach(() => {
    db.close();
  });

  describe('formatUserMessages', () => {
    it('should format turns with sequence numbers and timestamps', () => {
      const turns: Turn[] = [
        { sequence_num: 1, role: 'user', content: 'Build a REST API', timestamp: '2026-03-08T10:00:00' },
        { sequence_num: 3, role: 'user', content: 'Use PostgreSQL', timestamp: '2026-03-08T10:05:00' },
      ];

      const result = formatUserMessages(turns);

      expect(result).toContain('[Turn 1]');
      expect(result).toContain('Build a REST API');
      expect(result).toContain('[Turn 3]');
      expect(result).toContain('Use PostgreSQL');
    });

    it('should return placeholder for empty turns', () => {
      const result = formatUserMessages([]);
      expect(result).toContain('no user messages');
    });
  });

  describe('formatExistingInvariants', () => {
    it('should format invariants with source and scope', () => {
      const invariants: Invariant[] = [
        { id: 'inv-1', content: 'Must use TypeScript', source: 'user', priority: 5, session_id: 'session-1' },
        { id: 'inv-2', content: 'Global rule', source: 'system', priority: 1, session_id: null },
      ];

      const result = formatExistingInvariants(invariants);

      expect(result).toContain('[user]');
      expect(result).toContain('session-scoped');
      expect(result).toContain('[system]');
      expect(result).toContain('instance-level');
      expect(result).toContain('Must use TypeScript');
      expect(result).toContain('Global rule');
    });

    it('should return placeholder for empty invariants', () => {
      const result = formatExistingInvariants([]);
      expect(result).toContain('no active invariants');
    });
  });

  describe('composeDriftAuditInput', () => {
    it('should include user messages from session', () => {
      insertTurn(db, 'session-1', 'user', 'Build a REST API');

      const input = composeDriftAuditInput(
        db,
        'session-1',
        'API must return JSON'
      );

      expect(input['user_messages']).toContain('Build a REST API');
    });

    it('should include proposed invariant text', () => {
      const input = composeDriftAuditInput(
        db,
        'session-1',
        'System must use JWT auth',
        'User mentioned auth'
      );

      expect(input['proposed_invariant']).toContain('System must use JWT auth');
      expect(input['proposed_invariant']).toContain('User mentioned auth');
    });

    it('should include existing invariants', () => {
      insertInvariant(db, 'Must use TypeScript', 'user', 'session-1');

      const input = composeDriftAuditInput(
        db,
        'session-1',
        'New invariant'
      );

      expect(input['existing_invariants']).toContain('Must use TypeScript');
    });

    it('should include recent model turns', () => {
      insertTurn(db, 'session-1', 'user', 'Build something');
      insertTurn(db, 'session-1', 'assistant', 'I will use React');

      const input = composeDriftAuditInput(
        db,
        'session-1',
        'Must use React'
      );

      expect(input['recent_model_turns']).toContain('I will use React');
    });

    it('should handle empty session', () => {
      const input = composeDriftAuditInput(
        db,
        'session-1',
        'Some invariant'
      );

      expect(input['user_messages']).toContain('no user messages');
      expect(input['existing_invariants']).toContain('no active invariants');
      expect(input['recent_model_turns']).toContain('no assistant turns');
    });

    it('should say "None provided" when rationale is absent', () => {
      const input = composeDriftAuditInput(
        db,
        'session-1',
        'Test invariant'
      );

      expect(input['proposed_invariant']).toContain('None provided');
    });
  });
});
