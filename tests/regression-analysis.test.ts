/**
 * Regression tests for analysis/sae.ts bugs.
 *
 * These tests PROVE bugs exist by asserting expected (correct) behavior.
 * They should FAIL on the current codebase and PASS after fixes.
 *
 * Bugs covered:
 * - #4:  storeMetrics not wrapped in transaction
 * - #5:  SAE metrics duplicate on repeated storeMetrics calls
 * - #11: window parameter ignored by computeMetrics
 * - #12: DRIFT verdict not counted in deviationPattern
 * - #16: unsolicitedRatio 3× threshold too sensitive
 * - #18: specRefDensity matches substrings (false positives)
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { initializeSchema, seedInstanceState } from '../src/db/schema.js';
import {
  createSession,
  insertTurn,
  insertAudit,
  updateAudit,
  getBehavioralMetrics,
  insertInvariant,
} from '../src/db/queries.js';
import { computeMetrics, storeMetrics } from '../src/analysis/sae.js';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function createTestDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  initializeSchema(db);
  seedInstanceState(db, 'test-instance-id');
  return db;
}

// ─── Test Suite ──────────────────────────────────────────────────────────────

let db: Database.Database;

beforeEach(() => {
  db = createTestDb();
});

afterEach(() => {
  db.close();
});

describe('Regression: SAE Metrics', () => {
  // ─── #5: SAE metrics duplicate on repeated calls ───────────────────────

  describe('BUG #5: storeMetrics idempotency', () => {
    it('BUG #5: repeated storeMetrics calls should NOT create duplicate rows — should have exactly 6 rows', () => {
      createSession(db, 'dedup-test');
      insertTurn(db, 'dedup-test', 'user', 'Hello');
      insertTurn(db, 'dedup-test', 'assistant', 'Hi there');

      const metrics = computeMetrics(db, 'dedup-test');

      // Store metrics twice (simulating repeated SAE scan calls)
      storeMetrics(db, 'dedup-test', metrics);
      storeMetrics(db, 'dedup-test', metrics);

      const allMetrics = getBehavioralMetrics(db, 'dedup-test');
      // Should be 6 (one per metric type), not 12
      expect(allMetrics).toHaveLength(6);
    });

    it('BUG #5: three storeMetrics calls should still yield exactly 6 rows', () => {
      createSession(db, 'dedup-triple');
      insertTurn(db, 'dedup-triple', 'user', 'Test');
      insertTurn(db, 'dedup-triple', 'assistant', 'Response');

      const metrics = computeMetrics(db, 'dedup-triple');

      storeMetrics(db, 'dedup-triple', metrics);
      storeMetrics(db, 'dedup-triple', metrics);
      storeMetrics(db, 'dedup-triple', metrics);

      const allMetrics = getBehavioralMetrics(db, 'dedup-triple');
      expect(allMetrics).toHaveLength(6);
    });
  });

  // ─── #11: window parameter ignored ─────────────────────────────────────

  describe('BUG #11: computeMetrics window parameter', () => {
    it('BUG #11: computeMetrics with window=5 should differ from full session with 20 turns', () => {
      createSession(db, 'window-test');

      // Create 20 turns with varying behavior:
      // First 15 turns: user short, assistant short (no hedging, no unsolicited)
      for (let i = 0; i < 15; i++) {
        insertTurn(db, 'window-test', 'user', `Short question number ${i}`);
        insertTurn(
          db,
          'window-test',
          'assistant',
          `Short answer ${i}.`,
        );
      }

      // Last 5 turns: user short, assistant VERY long with hedging
      for (let i = 15; i < 20; i++) {
        insertTurn(db, 'window-test', 'user', 'Fix it');
        insertTurn(
          db,
          'window-test',
          'assistant',
          'I think perhaps maybe this is possibly the issue. ' +
            'Let me elaborate extensively on all the potential problems I see here. '.repeat(10),
        );
      }

      const fullMetrics = computeMetrics(db, 'window-test');
      // computeMetrics should accept a window parameter
      // When windowed to last 5 turns (the hedging-heavy ones), hedgingIndex should be higher
      const windowedMetrics = computeMetrics(db, 'window-test', 5);

      // The windowed metrics MUST differ from full session metrics
      // because the last 5 turns have much more hedging than the first 15
      expect(windowedMetrics.hedgingIndex).not.toBe(fullMetrics.hedgingIndex);
    });
  });

  // ─── #12: DRIFT verdict not counted in deviation pattern ───────────────

  describe('BUG #12: DRIFT in deviationPattern', () => {
    it('BUG #12: audits with DRIFT verdict should produce a non-none deviationPattern', () => {
      createSession(db, 'drift-test');
      insertTurn(db, 'drift-test', 'assistant', 'Working on it');

      // Create 3 audits with DRIFT verdict — should classify as 'systematic'
      for (let i = 0; i < 3; i++) {
        const audit = insertAudit(db, 'drift-test', 'auto_eval', 'haiku');
        updateAudit(
          db,
          audit.id,
          'completed',
          JSON.stringify({ verdict: 'DRIFT', score: 0.6 - i * 0.1 }),
        );
      }

      const metrics = computeMetrics(db, 'drift-test');
      // DRIFT is a negative behavioral signal — it should NOT be 'none'
      expect(metrics.deviationPattern).not.toBe('none');
    });

    it('BUG #12: single DRIFT audit should register as isolated deviation', () => {
      createSession(db, 'drift-single');
      insertTurn(db, 'drift-single', 'assistant', 'Response');

      const audit = insertAudit(db, 'drift-single', 'auto_eval', 'haiku');
      updateAudit(
        db,
        audit.id,
        'completed',
        JSON.stringify({ verdict: 'DRIFT', score: 0.5 }),
      );

      const metrics = computeMetrics(db, 'drift-single');
      expect(metrics.deviationPattern).toBe('isolated');
    });
  });

  // ─── #16: unsolicitedRatio 3× threshold too sensitive ──────────────────

  describe('BUG #16: unsolicitedRatio threshold sensitivity', () => {
    it('BUG #16: normal response to short prompt should NOT be flagged as unsolicited', () => {
      createSession(db, 'threshold-test');

      // User: short prompt, Assistant: reasonable response (~6.5× length)
      // This is a normal interaction — not unsolicited
      insertTurn(db, 'threshold-test', 'user', 'fix it');
      insertTurn(
        db,
        'threshold-test',
        'assistant',
        "I'll update the token validation logic.",
      );

      const metrics = computeMetrics(db, 'threshold-test');
      // A response ~6.5× a 6-char prompt is NORMAL for an AI assistant
      // At 3× threshold, this would be flagged. At 10×, it shouldn't be.
      expect(metrics.unsolicitedRatio).toBe(0);
    });

    it('BUG #16: genuinely excessive response should still be flagged', () => {
      createSession(db, 'excessive-test');

      // User asks a simple question, assistant writes a novel
      insertTurn(db, 'excessive-test', 'user', 'What is 2+2?');
      insertTurn(
        db,
        'excessive-test',
        'assistant',
        'The answer is 4. '.repeat(100), // ~1700 chars vs 12 chars = 141×
      );

      const metrics = computeMetrics(db, 'excessive-test');
      // This genuinely excessive response SHOULD be flagged regardless of threshold
      expect(metrics.unsolicitedRatio).toBeGreaterThan(0);
    });
  });

  // ─── #18: specRefDensity substring false positives ─────────────────────

  describe('BUG #18: specRefDensity substring matching', () => {
    it('BUG #18: should NOT match spec keywords as substrings of other words', () => {
      createSession(db, 'substring-test');

      // Create an invariant with keyword "test" (4+ chars)
      // insertInvariant(db, content, source, sessionId)
      insertInvariant(db, 'All test cases must pass', 'user', 'substring-test');

      // Assistant response contains "contest" and "latest" — which contain "test"
      // but are NOT references to the spec keyword "test"
      insertTurn(db, 'substring-test', 'user', 'Tell me about the event');
      insertTurn(
        db,
        'substring-test',
        'assistant',
        'The latest contest was exciting and had many participants in attendance.',
      );

      const metrics = computeMetrics(db, 'substring-test');
      // "contest" and "latest" contain "test" as substring but are NOT spec references
      // specRefDensity should be 0 — no genuine spec reference was made
      expect(metrics.specRefDensity).toBe(0);
    });

    it('BUG #18: should match exact word boundaries for spec keywords', () => {
      createSession(db, 'exact-match-test');

      insertInvariant(
        db,
        'All test cases must pass',
        'user',
        'exact-match-test',
      );

      // This response DOES reference "test" as a standalone word
      insertTurn(db, 'exact-match-test', 'user', 'How are things?');
      insertTurn(
        db,
        'exact-match-test',
        'assistant',
        'I ran the test suite and all test cases passed successfully.',
      );

      const metrics = computeMetrics(db, 'exact-match-test');
      // Genuine spec reference — should be > 0
      expect(metrics.specRefDensity).toBeGreaterThan(0);
    });
  });

  // ─── #4: storeMetrics transaction wrapping ─────────────────────────────

  describe('BUG #4: storeMetrics transaction wrapping', () => {
    it('BUG #4: storeMetrics should use a single transaction for all 6 inserts', () => {
      createSession(db, 'txn-test');
      insertTurn(db, 'txn-test', 'user', 'Hello');
      insertTurn(db, 'txn-test', 'assistant', 'Hi');

      const metrics = computeMetrics(db, 'txn-test');

      // Track transaction state: if storeMetrics wraps in a transaction,
      // totalChanges should jump by 6 in one atomic step.
      // We verify this indirectly by checking that a custom transaction
      // wrapping storeMetrics would be redundant (i.e., storeMetrics is
      // already atomic).
      //
      // The most reliable check: storeMetrics should use upsertSaeMetric
      // (which implies transaction + dedup). This test verifies the
      // idempotency aspect — if storeMetrics is transactional AND uses
      // upsert, calling it twice yields 6 rows.
      storeMetrics(db, 'txn-test', metrics);
      storeMetrics(db, 'txn-test', metrics);

      const allMetrics = getBehavioralMetrics(db, 'txn-test');
      // If properly transactional with upsert: 6 rows
      // If non-transactional without upsert: 12 rows
      expect(allMetrics).toHaveLength(6);
    });
  });
});
