/**
 * Tests for drift-detection input composition — what the invariant_drift
 * auditor receives when the agent proposes an invariant
 * (panopticon_harness_session_invariants_set).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { initializeSchema, seedInstanceState } from '../src/db/schema.js';
import { createSession, insertTurn, insertInvariant } from '../src/db/queries.js';
import {
  composeDriftAuditInput,
  formatUserMessages,
  formatExistingInvariants,
} from '../src/invariants/drift-detection.js';
import type { Turn, Invariant } from '../src/invariants/drift-detection.js';

/** Create a fresh in-memory database with schema + seed. */
function createTestDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  initializeSchema(db);
  seedInstanceState(db, 'test-instance');
  return db;
}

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
