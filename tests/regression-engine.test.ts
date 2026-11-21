/**
 * Regression tests for audit engine behavior that once was wrong:
 * - #7:  a budget-blocked job is discarded, so it never blocks other sessions' jobs
 * - #14: critical audit jobs run even while the circuit breaker is open
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { initializeSchema, seedInstanceState } from '../src/db/schema.js';
import { AuditEngine, isCriticalAuditType } from '../src/audit/engine.js';
import { createSession } from '../src/db/queries.js';
import type { AuditBridge, AuditBridgeResult } from '../src/audit/bridge.js';
import type { AuditJob } from '../src/audit/engine.js';
import type { AuditType } from '../src/config.js';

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

/** Create a mock bridge that returns configurable results. */
function createMockBridge(
  resultOverride?: Partial<AuditBridgeResult>,
): AuditBridge & { calls: Array<{ model: string; dataPayload: string }> } {
  const calls: Array<{ model: string; dataPayload: string }> = [];
  return {
    calls,
    executeAudit: vi.fn(
      async (
        model: 'haiku' | 'sonnet' | 'opus',
        dataPayload: string,
        _outputSchema: Record<string, unknown>,
        _timeoutMs: number,
        _agentName?: string,
        _projectDir?: string,
      ): Promise<AuditBridgeResult> => {
        calls.push({ model, dataPayload });
        return {
          success: true,
          output: {
            score: 0.9,
            verdict: 'PASS',
            deviations: [],
            reasoning: 'All checks passed.',
            confidence: 0.95,
          },
          rawOutput: '{}',
          error: null,
          durationMs: 100,
          costUsd: 0.01,
          ...resultOverride,
        };
      },
    ),
  };
}

/** Create a failing mock bridge. */
function createFailingBridge(): AuditBridge {
  return {
    executeAudit: vi.fn(async (): Promise<AuditBridgeResult> => ({
      success: false,
      output: null,
      rawOutput: '',
      error: 'Subprocess crashed',
      durationMs: 50,
      costUsd: 0.005,
    })),
  };
}

/** Build a minimal AuditJob for testing. */
function makeJob(overrides?: Partial<AuditJob>): AuditJob {
  return {
    id: `job-${Math.random().toString(36).slice(2, 8)}`,
    type: 'auto_eval' as AuditType,
    priority: 'standard',
    sessionId: 'test-session-1',
    config: {
      model: 'haiku',
      agentName: 'panopticon-auto-eval',
      inputData: { model_output: 'Hello world' },
      outputSchema: { type: 'object' },
      timeoutMs: 15_000,
    },
    createdAt: Date.now(),
    ...overrides,
  };
}

// ─── Regression Tests ────────────────────────────────────────────────────────

describe('Regression: Audit Engine Bugs', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createTestDb();
    createSession(db, 'test-session-1');
    createSession(db, 'test-session-2');
    createSession(db, 'test-session-3');
  });

  afterEach(() => {
    db.close();
  });

  // ─── #7: no head-of-line blocking, no infinite loop ─────────────────────

  describe('Regression #7: Budget-blocked job should be discarded, not re-queued', () => {
    it('should NOT re-enqueue a budget-blocked job to front of queue', async () => {
      // Use expensive bridge: single call exhausts $2 session cap
      const bridge = createMockBridge({ costUsd: 3.0 });
      const engine = new AuditEngine(db, bridge);

      // Enqueue ALL jobs BEFORE any processing — they all pass enqueue budget check at $0
      engine.enqueue(makeJob({
        id: 'job-first',
        type: 'auto_eval',
        sessionId: 'test-session-1',
      }));
      engine.enqueue(makeJob({
        id: 'job-blocked',
        type: 'blind_eval',
        sessionId: 'test-session-1',
      }));
      engine.enqueue(makeJob({
        id: 'job-other-session',
        type: 'auto_eval',
        sessionId: 'test-session-2',
      }));

      expect(engine.status().queued).toBe(3);

      // Process first job — exhausts session-1 budget ($3.00 > $2 cap)
      await engine.processNext();
      expect(bridge.calls.length).toBe(1);
      expect(engine.status().queued).toBe(2);

      // processNext should handle session-1's blocked job AND let session-2 through
      await engine.processNext(); // Dequeues job-blocked (s1), budget exceeded
      await engine.processNext(); // Should dequeue job-other-session (s2)

      // The blocked job is discarded, not put back at the front: session-2's
      // job is processed (bridge called a 2nd time).
      expect(bridge.calls.length).toBe(2);
    });

    it('should discard budget-exhausted jobs instead of looping forever', async () => {
      const bridge = createMockBridge({ costUsd: 3.0 });
      const engine = new AuditEngine(db, bridge);

      // Enqueue both BEFORE processing (both pass enqueue check at $0)
      engine.enqueue(makeJob({
        id: 'job-exhaust',
        type: 'auto_eval',
        sessionId: 'test-session-1',
      }));
      engine.enqueue(makeJob({
        id: 'job-blocked',
        type: 'blind_eval',
        sessionId: 'test-session-1',
      }));

      // Process first — exhausts budget
      await engine.processNext();
      expect(bridge.calls.length).toBe(1);

      // Process second — should be discarded, not re-queued
      await engine.processNext();

      // Discarded, not put back: the queue is empty.
      expect(engine.status().queued).toBe(0);
    });

    it('should not create infinite loop on repeated processNext calls', async () => {
      const bridge = createMockBridge({ costUsd: 3.0 });
      const engine = new AuditEngine(db, bridge);

      // Enqueue both BEFORE processing
      engine.enqueue(makeJob({
        id: 'job-exhaust',
        type: 'auto_eval',
        sessionId: 'test-session-1',
      }));
      engine.enqueue(makeJob({
        id: 'job-blocked',
        type: 'blind_eval',
        sessionId: 'test-session-1',
      }));

      // Exhaust budget
      await engine.processNext();

      // Call processNext 5 times — blocked job should be handled once, not cycle
      for (let i = 0; i < 5; i++) {
        await engine.processNext();
      }

      // Discarded on the first hit: the queue is empty, nothing cycles.
      expect(engine.status().queued).toBe(0);
    });
  });

  // ─── #14: critical audits pass the circuit breaker ──────────────────────

  describe('Regression #14: Critical audits should bypass circuit breaker', () => {
    it('should process critical audit jobs even when circuit breaker is tripped', async () => {
      const failBridge = createFailingBridge();
      const engine = new AuditEngine(db, failBridge);

      // Trip the circuit breaker: 3 consecutive failures
      for (let i = 0; i < 3; i++) {
        engine.enqueue(makeJob({
          type: ['auto_eval', 'blind_eval', 'lazy_audit'][i] as AuditType,
          sessionId: `test-session-${i + 1}`,
        }));
        await engine.processNext();
      }

      // Verify circuit breaker is tripped
      expect(engine.status().circuitBreakerTripped).toBe(true);

      // Enqueue a critical job
      const criticalJob = makeJob({
        type: 'report_investigation' as AuditType,
        priority: 'critical',
        sessionId: 'test-session-1',
      });
      engine.enqueue(criticalJob);

      // processNext should process the critical job despite circuit breaker
      await engine.processNext();

      // The circuit breaker holds back routine jobs only: the critical job is
      // dequeued and attempted.
      expect(engine.status().queued).toBe(0);
    });

    it('should still block non-critical jobs when circuit breaker is tripped', async () => {
      const failBridge = createFailingBridge();
      const engine = new AuditEngine(db, failBridge);

      // Trip the circuit breaker
      for (let i = 0; i < 3; i++) {
        engine.enqueue(makeJob({
          type: ['auto_eval', 'blind_eval', 'lazy_audit'][i] as AuditType,
          sessionId: `test-session-${i + 1}`,
        }));
        await engine.processNext();
      }

      expect(engine.status().circuitBreakerTripped).toBe(true);

      // Non-critical job should remain blocked
      engine.enqueue(makeJob({
        type: 'behavioral_scan' as AuditType,
        priority: 'standard',
        sessionId: 'test-session-1',
      }));
      await engine.processNext();

      // Non-critical should stay queued (this behavior is correct — should pass)
      expect(engine.status().queued).toBe(1);
    });

    it('should confirm report_investigation is in CRITICAL_AUDIT_TYPES', () => {
      expect(isCriticalAuditType('report_investigation')).toBe(true);
      expect(isCriticalAuditType('auto_eval')).toBe(false);
    });
  });
});
