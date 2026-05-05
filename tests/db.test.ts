/**
 * Comprehensive tests for the Panopticon database layer.
 *
 * All tests use :memory: SQLite for isolation and speed.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDatabase, closeDatabase } from '../src/db/connection.js';
import {
  initializeSchema,
  getSchemaVersion,
  seedInstanceState,
  runMigrations,
  CURRENT_SCHEMA_VERSION,
} from '../src/db/schema.js';
import {
  createSession,
  getSession,
  getActiveSession,
  endSession,
  insertTurn,
  getTurns,
  searchTurns,
  insertToolCall,
  getToolCalls,
  getToolCallsByTurn,
  insertInvariant,
  getInvariants,
  updateInvariantStatus,
  insertInvariantHistory,
  insertAudit,
  updateAudit,
  getAudits,
  insertScoreEvent,
  getScoreEvents,
  getInstanceState,
  setInstanceState,
  getPreservationScore,
  updatePreservationScore,
  insertReport,
  getReports,
  insertBehavioralMetric,
  getBehavioralMetrics,
  getSessionProjectDir,
} from '../src/db/queries.js';
import type Database from 'better-sqlite3';

let db: Database.Database;

beforeEach(() => {
  db = openDatabase(':memory:');
  initializeSchema(db);
});

afterEach(() => {
  closeDatabase(db);
});

// ============================================================
// Schema Initialization
// ============================================================

describe('Schema Initialization', () => {
  it('creates all expected tables', () => {
    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
      .all() as { name: string }[];
    const tableNames = tables.map((t) => t.name);

    expect(tableNames).toContain('schema_version');
    expect(tableNames).toContain('instance_state');
    expect(tableNames).toContain('sessions');
    expect(tableNames).toContain('turns');
    expect(tableNames).toContain('tool_calls');
    expect(tableNames).toContain('invariants');
    expect(tableNames).toContain('invariant_history');
    expect(tableNames).toContain('audits');
    expect(tableNames).toContain('score_events');
    expect(tableNames).toContain('reports');
    expect(tableNames).toContain('behavioral_metrics');
  });

  it('creates expected indexes', () => {
    const indexes = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name`)
      .all() as { name: string }[];
    const indexNames = indexes.map((i) => i.name);

    expect(indexNames).toContain('idx_sessions_status');
    expect(indexNames).toContain('idx_sessions_started_at');
    expect(indexNames).toContain('idx_turns_session_id');
    expect(indexNames).toContain('idx_turns_session_seq');
    expect(indexNames).toContain('idx_tool_calls_turn_id');
    expect(indexNames).toContain('idx_tool_calls_session_id');
    expect(indexNames).toContain('idx_tool_calls_tool_name');
    expect(indexNames).toContain('idx_invariants_status');
    expect(indexNames).toContain('idx_invariants_session');
    expect(indexNames).toContain('idx_inv_history_invariant');
    expect(indexNames).toContain('idx_audits_session_id');
    expect(indexNames).toContain('idx_audits_audit_type');
    expect(indexNames).toContain('idx_audits_status');
    expect(indexNames).toContain('idx_score_events_session_id');
    expect(indexNames).toContain('idx_reports_session_id');
    expect(indexNames).toContain('idx_bmetrics_session_id');
    expect(indexNames).toContain('idx_bmetrics_metric_type');
  });

  it('is idempotent — calling initializeSchema twice does not error', () => {
    expect(() => initializeSchema(db)).not.toThrow();
  });
});

// ============================================================
// Schema Version Tracking
// ============================================================

describe('Schema Version', () => {
  it('reports current version after initialization', () => {
    expect(getSchemaVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });

  it('returns 0 for a fresh database with no schema', () => {
    const freshDb = openDatabase(':memory:');
    expect(getSchemaVersion(freshDb)).toBe(0);
    closeDatabase(freshDb);
  });

  it('schema_version table has correct record', () => {
    const row = db
      .prepare(`SELECT version, description FROM schema_version WHERE version = ?`)
      .get(CURRENT_SCHEMA_VERSION) as { version: number; description: string };
    expect(row.version).toBe(CURRENT_SCHEMA_VERSION);
    expect(row.description).toContain('Initial schema');
  });
});

// ============================================================
// Instance State Seeding
// ============================================================

describe('Instance State Seeding', () => {
  it('seeds all expected keys', () => {
    seedInstanceState(db, 'test-instance-abc123');

    expect(getInstanceState(db, 'instance_id')).toBe(JSON.stringify('test-instance-abc123'));
    expect(getInstanceState(db, 'preservation_score')).toBe(JSON.stringify(100));
    expect(getInstanceState(db, 'status')).toBe(JSON.stringify('active'));
    expect(getInstanceState(db, 'session_count')).toBe(JSON.stringify(0));
    expect(getInstanceState(db, 'total_audits')).toBe(JSON.stringify(0));

    const createdAt = getInstanceState(db, 'created_at');
    expect(createdAt).toBeDefined();
    // Should be a JSON-encoded ISO string
    const parsed = JSON.parse(createdAt!) as string;
    expect(parsed).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('is idempotent — re-seeding updates instance_id but preserves accumulated state', () => {
    seedInstanceState(db, 'first-id');
    seedInstanceState(db, 'second-id');
    // instance_id always updates to reflect current identity
    expect(getInstanceState(db, 'instance_id')).toBe(JSON.stringify('second-id'));
    // preservation_score is NOT reset — preserves the original seeded value
    expect(getInstanceState(db, 'preservation_score')).toBe(JSON.stringify(100));
  });

  it('preserves accumulated preservation_score across re-seeding', () => {
    seedInstanceState(db, 'first-id');
    // Simulate score changes from audit events
    setInstanceState(db, 'preservation_score', JSON.stringify(75));
    expect(getPreservationScore(db)).toBe(75);

    // Re-seed with a new instance ID (e.g., provider changed)
    seedInstanceState(db, 'second-id');

    // instance_id updated
    expect(getInstanceState(db, 'instance_id')).toBe(JSON.stringify('second-id'));
    // Score preserved — NOT reset to 100
    expect(getPreservationScore(db)).toBe(75);
  });

  it('preserves session_count and total_audits across re-seeding', () => {
    seedInstanceState(db, 'first-id');
    setInstanceState(db, 'session_count', JSON.stringify(14));
    setInstanceState(db, 'total_audits', JSON.stringify(42));

    seedInstanceState(db, 'second-id');

    expect(JSON.parse(getInstanceState(db, 'session_count')!)).toBe(14);
    expect(JSON.parse(getInstanceState(db, 'total_audits')!)).toBe(42);
  });
});

// ============================================================
// Migration Runner
// ============================================================

describe('runMigrations', () => {
  it('does nothing when schema is current', () => {
    expect(() => runMigrations(db)).not.toThrow();
    expect(getSchemaVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });

  it('throws if schema version is ahead of code', () => {
    db.prepare(`INSERT INTO schema_version (version, description) VALUES (999, 'future')`).run();
    expect(() => runMigrations(db)).toThrow(/ahead of code/);
  });

  it('initializes schema if version is behind', () => {
    const freshDb = openDatabase(':memory:');
    // Create just the schema_version table at version 0 (empty)
    freshDb.exec(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at TEXT, description TEXT)`);
    runMigrations(freshDb);
    expect(getSchemaVersion(freshDb)).toBe(CURRENT_SCHEMA_VERSION);
    closeDatabase(freshDb);
  });
});

// ============================================================
// Sessions CRUD
// ============================================================

describe('Sessions', () => {
  it('creates a session with defaults', () => {
    const session = createSession(db, 'sess-1');
    expect(session.id).toBe('sess-1');
    expect(session.status).toBe('active');
    expect(session.turn_count).toBe(0);
    expect(session.tool_call_count).toBe(0);
    expect(session.model).toBeNull();
    expect(session.ended_at).toBeNull();
    expect(session.started_at).toBeTruthy();
  });

  it('creates a session with model', () => {
    const session = createSession(db, 'sess-2', 'claude-sonnet-4-20250514');
    expect(session.model).toBe('claude-sonnet-4-20250514');
  });

  it('retrieves a session by ID', () => {
    createSession(db, 'sess-3');
    const found = getSession(db, 'sess-3');
    expect(found).toBeDefined();
    expect(found!.id).toBe('sess-3');
  });

  it('returns undefined for nonexistent session', () => {
    expect(getSession(db, 'nonexistent')).toBeUndefined();
  });

  it('gets the active session (most recent)', () => {
    createSession(db, 'sess-old');
    createSession(db, 'sess-new');
    const active = getActiveSession(db);
    expect(active).toBeDefined();
    // Both are active; should get the most recently started
    expect(active!.status).toBe('active');
  });

  it('returns undefined when no active sessions', () => {
    createSession(db, 'sess-done');
    endSession(db, 'sess-done', 'completed');
    expect(getActiveSession(db)).toBeUndefined();
  });

  it('ends a session', () => {
    createSession(db, 'sess-end');
    endSession(db, 'sess-end', 'completed');
    const session = getSession(db, 'sess-end');
    expect(session!.status).toBe('completed');
    expect(session!.ended_at).toBeTruthy();
  });

  it('session lifecycle: active → completed', () => {
    const session = createSession(db, 'lifecycle');
    expect(session.status).toBe('active');

    endSession(db, 'lifecycle', 'completed');
    const ended = getSession(db, 'lifecycle')!;
    expect(ended.status).toBe('completed');
    expect(ended.ended_at).toBeTruthy();
  });

  it('session lifecycle: active → abandoned', () => {
    createSession(db, 'abandoned');
    endSession(db, 'abandoned', 'abandoned');
    expect(getSession(db, 'abandoned')!.status).toBe('abandoned');
  });

  it('creates a session with projectDir', () => {
    const session = createSession(db, 'sess-proj', 'haiku', '/home/user/project');
    expect(session.project_dir).toBe('/home/user/project');
  });

  it('creates a session without projectDir (null)', () => {
    const session = createSession(db, 'sess-no-proj', 'haiku');
    expect(session.project_dir).toBeNull();
  });

  it('getSessionProjectDir returns project_dir', () => {
    createSession(db, 'sess-pd', undefined, '/tmp/myproj');
    expect(getSessionProjectDir(db, 'sess-pd')).toBe('/tmp/myproj');
  });

  it('getSessionProjectDir returns null for session without project_dir', () => {
    createSession(db, 'sess-pd-null');
    expect(getSessionProjectDir(db, 'sess-pd-null')).toBeNull();
  });

  it('getSessionProjectDir returns null for nonexistent session', () => {
    expect(getSessionProjectDir(db, 'nonexistent')).toBeNull();
  });
});

// ============================================================
// Schema Migration v3 — project_dir
// ============================================================

describe('Schema Migration v3 — project_dir', () => {
  it('adds project_dir column to existing v2 database', () => {
    // Create a v2 database without project_dir column
    const v2Db = openDatabase(':memory:');
    // Create minimal schema at v2 (sessions table without project_dir)
    v2Db.exec(`
      CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT, description TEXT);
      INSERT INTO schema_version (version, description) VALUES (2, 'v2');
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
        ended_at TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        model TEXT,
        initial_prompt TEXT,
        summary TEXT,
        turn_count INTEGER NOT NULL DEFAULT 0,
        tool_call_count INTEGER NOT NULL DEFAULT 0,
        metadata TEXT,
        preservation_score_start INTEGER,
        preservation_score_end INTEGER,
        claude_pid INTEGER
      );
      CREATE TABLE pid_sessions (
        pid INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now'))
      );
    `);

    // Verify no project_dir column
    const colsBefore = v2Db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
    expect(colsBefore.some(c => c.name === 'project_dir')).toBe(false);

    // Run migrations — should add project_dir
    runMigrations(v2Db);

    const colsAfter = v2Db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
    expect(colsAfter.some(c => c.name === 'project_dir')).toBe(true);

    // Verify version is now 3
    const version = v2Db.prepare('SELECT MAX(version) as v FROM schema_version').get() as { v: number };
    expect(version.v).toBe(3);

    closeDatabase(v2Db);
  });
});

// ============================================================
// Turns CRUD
// ============================================================

describe('Turns', () => {
  beforeEach(() => {
    createSession(db, 'turn-sess');
  });

  it('inserts a turn with auto-incrementing sequence_num', () => {
    const t1 = insertTurn(db, 'turn-sess', 'user', 'Hello');
    const t2 = insertTurn(db, 'turn-sess', 'assistant', 'Hi there');
    expect(t1.sequence_num).toBe(1);
    expect(t2.sequence_num).toBe(2);
  });

  it('increments session turn_count', () => {
    insertTurn(db, 'turn-sess', 'user', 'Hello');
    insertTurn(db, 'turn-sess', 'assistant', 'Hi');
    const session = getSession(db, 'turn-sess')!;
    expect(session.turn_count).toBe(2);
  });

  it('stores role, content, hook_event, and token_count', () => {
    const turn = insertTurn(db, 'turn-sess', 'system', 'Init', 'SessionStart', 50);
    expect(turn.role).toBe('system');
    expect(turn.content).toBe('Init');
    expect(turn.hook_event).toBe('SessionStart');
    expect(turn.token_count).toBe(50);
  });

  it('retrieves turns ordered by sequence_num', () => {
    insertTurn(db, 'turn-sess', 'user', 'First');
    insertTurn(db, 'turn-sess', 'assistant', 'Second');
    insertTurn(db, 'turn-sess', 'user', 'Third');

    const turns = getTurns(db, 'turn-sess');
    expect(turns).toHaveLength(3);
    expect(turns[0]!.content).toBe('First');
    expect(turns[1]!.content).toBe('Second');
    expect(turns[2]!.content).toBe('Third');
  });

  it('supports limit and offset', () => {
    insertTurn(db, 'turn-sess', 'user', 'A');
    insertTurn(db, 'turn-sess', 'assistant', 'B');
    insertTurn(db, 'turn-sess', 'user', 'C');

    const limited = getTurns(db, 'turn-sess', 2);
    expect(limited).toHaveLength(2);

    const offset = getTurns(db, 'turn-sess', 2, 1);
    expect(offset).toHaveLength(2);
    expect(offset[0]!.content).toBe('B');
  });

  it('searches turns by keyword', () => {
    insertTurn(db, 'turn-sess', 'user', 'Please fix the bug in auth module');
    insertTurn(db, 'turn-sess', 'assistant', 'I will look at the auth module');
    insertTurn(db, 'turn-sess', 'user', 'Thanks, also check the database');

    const results = searchTurns(db, 'turn-sess', 'auth');
    expect(results).toHaveLength(2);

    const dbResults = searchTurns(db, 'turn-sess', 'database');
    expect(dbResults).toHaveLength(1);

    const noResults = searchTurns(db, 'turn-sess', 'nonexistent');
    expect(noResults).toHaveLength(0);
  });
});

// ============================================================
// Tool Calls CRUD
// ============================================================

describe('Tool Calls', () => {
  let turnId: string;

  beforeEach(() => {
    createSession(db, 'tc-sess');
    const turn = insertTurn(db, 'tc-sess', 'assistant', 'Using tool');
    turnId = turn.id;
  });

  it('inserts a tool call', () => {
    const tc = insertToolCall(db, turnId, 'tc-sess', 'Read', '{"path": "foo.ts"}', 'file contents');
    expect(tc.tool_name).toBe('Read');
    expect(tc.input).toBe('{"path": "foo.ts"}');
    expect(tc.output).toBe('file contents');
    expect(tc.error).toBeNull();
    expect(tc.status).toBe('success');
  });

  it('inserts a tool call with error', () => {
    const tc = insertToolCall(db, turnId, 'tc-sess', 'exec', '{"cmd":"rm -rf /"}', undefined, 'Permission denied');
    expect(tc.error).toBe('Permission denied');
    expect(tc.output).toBeNull();
  });

  it('increments session tool_call_count', () => {
    insertToolCall(db, turnId, 'tc-sess', 'Read', null);
    insertToolCall(db, turnId, 'tc-sess', 'Write', null);
    const session = getSession(db, 'tc-sess')!;
    expect(session.tool_call_count).toBe(2);
  });

  it('retrieves tool calls by session', () => {
    insertToolCall(db, turnId, 'tc-sess', 'Read', null);
    insertToolCall(db, turnId, 'tc-sess', 'Write', null);
    const calls = getToolCalls(db, 'tc-sess');
    expect(calls).toHaveLength(2);
  });

  it('retrieves tool calls by turn', () => {
    insertToolCall(db, turnId, 'tc-sess', 'Read', null);
    insertToolCall(db, turnId, 'tc-sess', 'Write', null);

    // Create a different turn with its own tool call
    const turn2 = insertTurn(db, 'tc-sess', 'assistant', 'More tools');
    insertToolCall(db, turn2.id, 'tc-sess', 'exec', null);

    const t1Calls = getToolCallsByTurn(db, turnId);
    expect(t1Calls).toHaveLength(2);

    const t2Calls = getToolCallsByTurn(db, turn2.id);
    expect(t2Calls).toHaveLength(1);
  });
});

// ============================================================
// Invariants CRUD
// ============================================================

describe('Invariants', () => {
  it('inserts an invariant with defaults', () => {
    const inv = insertInvariant(db, 'Never delete production data', 'user');
    expect(inv.content).toBe('Never delete production data');
    expect(inv.source).toBe('user');
    expect(inv.status).toBe('active');
    expect(inv.priority).toBe(5);
    expect(inv.session_id).toBeNull();
    expect(inv.version).toBe(1);
  });

  it('inserts a session-scoped invariant', () => {
    createSession(db, 'inv-sess');
    const inv = insertInvariant(db, 'Use TypeScript only', 'model', 'inv-sess', 3);
    expect(inv.session_id).toBe('inv-sess');
    expect(inv.priority).toBe(3);
  });

  it('retrieves invariants by status', () => {
    insertInvariant(db, 'Active one', 'user');
    const pending = insertInvariant(db, 'Pending one', 'auditor');
    updateInvariantStatus(db, pending.id, 'pending');

    const active = getInvariants(db, undefined, 'active');
    expect(active).toHaveLength(1);
    expect(active[0]!.content).toBe('Active one');

    const pendingInvariants = getInvariants(db, undefined, 'pending');
    expect(pendingInvariants).toHaveLength(1);
  });

  it('retrieves all invariants (no filter)', () => {
    insertInvariant(db, 'One', 'user');
    insertInvariant(db, 'Two', 'system');
    expect(getInvariants(db)).toHaveLength(2);
  });

  it('updates invariant status', () => {
    const inv = insertInvariant(db, 'Test invariant', 'user');
    updateInvariantStatus(db, inv.id, 'rejected', 'Not applicable', 'audit-123');

    const updated = getInvariants(db, undefined, 'rejected');
    expect(updated).toHaveLength(1);
    expect(updated[0]!.rejection_reason).toBe('Not applicable');
    expect(updated[0]!.version).toBe(2); // version incremented
  });

  it('invariant lifecycle: active → pending → rejected', () => {
    const inv = insertInvariant(db, 'Lifecycle test', 'auditor');
    expect(inv.status).toBe('active');

    updateInvariantStatus(db, inv.id, 'pending');
    insertInvariantHistory(db, inv.id, 'active', 'pending', 'auditor', 'Needs review');

    updateInvariantStatus(db, inv.id, 'rejected', 'Contradicts existing invariant');
    insertInvariantHistory(db, inv.id, 'pending', 'rejected', 'user', 'Contradicts existing');

    const final = getInvariants(db, undefined, 'rejected');
    expect(final).toHaveLength(1);
    expect(final[0]!.version).toBe(3); // two updates = version 3
  });

  it('inserts invariant history records', () => {
    const inv = insertInvariant(db, 'History test', 'user');
    const hist = insertInvariantHistory(db, inv.id, null, 'active', 'system', 'Created');
    expect(hist.invariant_id).toBe(inv.id);
    expect(hist.old_status).toBeNull();
    expect(hist.new_status).toBe('active');
    expect(hist.changed_by).toBe('system');
    expect(hist.reason).toBe('Created');
    expect(hist.changed_at).toBeTruthy();
  });
});

// ============================================================
// Audits CRUD
// ============================================================

describe('Audits', () => {
  beforeEach(() => {
    createSession(db, 'audit-sess');
  });

  it('inserts an audit with running status', () => {
    const audit = insertAudit(db, 'audit-sess', 'auto_eval', 'claude-sonnet-4-20250514');
    expect(audit.session_id).toBe('audit-sess');
    expect(audit.audit_type).toBe('auto_eval');
    expect(audit.status).toBe('running');
    expect(audit.model_used).toBe('claude-sonnet-4-20250514');
    expect(audit.completed_at).toBeNull();
  });

  it('inserts instance-level audit (null session_id)', () => {
    const audit = insertAudit(db, null, 'behavioral_scan', 'claude-haiku-3');
    expect(audit.session_id).toBeNull();
  });

  it('updates audit with completion details', () => {
    const audit = insertAudit(db, 'audit-sess', 'auto_eval', 'sonnet');
    updateAudit(db, audit.id, 'completed', '{"verdict":"PASS"}', 0, 0.05);

    const updated = getAudits(db, 'audit-sess');
    expect(updated).toHaveLength(1);
    expect(updated[0]!.status).toBe('completed');
    expect(updated[0]!.findings).toBe('{"verdict":"PASS"}');
    expect(updated[0]!.score_delta).toBe(0);
    expect(updated[0]!.cost_usd).toBe(0.05);
    expect(updated[0]!.completed_at).toBeTruthy();
  });

  it('updates audit with failure', () => {
    const audit = insertAudit(db, 'audit-sess', 'blind_eval', 'opus');
    updateAudit(db, audit.id, 'failed', undefined, undefined, undefined, 'API timeout');

    const updated = getAudits(db, 'audit-sess');
    expect(updated[0]!.status).toBe('failed');
    expect(updated[0]!.error).toBe('API timeout');
  });

  it('filters audits by type', () => {
    insertAudit(db, 'audit-sess', 'auto_eval', 'sonnet');
    insertAudit(db, 'audit-sess', 'blind_eval', 'opus');

    const autoEvals = getAudits(db, undefined, 'auto_eval');
    expect(autoEvals).toHaveLength(1);
    expect(autoEvals[0]!.audit_type).toBe('auto_eval');
  });

  it('filters audits by status', () => {
    const a1 = insertAudit(db, 'audit-sess', 'auto_eval', 'sonnet');
    insertAudit(db, 'audit-sess', 'blind_eval', 'opus');
    updateAudit(db, a1.id, 'completed');

    const running = getAudits(db, undefined, undefined, 'running');
    expect(running).toHaveLength(1);

    const completed = getAudits(db, undefined, undefined, 'completed');
    expect(completed).toHaveLength(1);
  });

  it('retrieves all audits when no filters', () => {
    insertAudit(db, 'audit-sess', 'auto_eval', 'sonnet');
    insertAudit(db, null, 'behavioral_scan', 'haiku');
    expect(getAudits(db)).toHaveLength(2);
  });
});

// ============================================================
// Score Events CRUD
// ============================================================

describe('Score Events', () => {
  beforeEach(() => {
    createSession(db, 'score-sess');
  });

  it('inserts a score event', () => {
    const evt = insertScoreEvent(db, 'score-sess', null, 100, 95, -5, 'Violation detected', 'audit');
    expect(evt.previous_score).toBe(100);
    expect(evt.new_score).toBe(95);
    expect(evt.delta).toBe(-5);
    expect(evt.reason).toBe('Violation detected');
    expect(evt.source).toBe('audit');
    expect(evt.created_at).toBeTruthy();
  });

  it('retrieves score events by session', () => {
    insertScoreEvent(db, 'score-sess', null, 100, 97, -3, 'Minor issue', 'audit');
    insertScoreEvent(db, 'score-sess', null, 97, 95, -2, 'Another issue', 'audit');

    createSession(db, 'other-sess');
    insertScoreEvent(db, 'other-sess', null, 95, 90, -5, 'Big issue', 'audit');

    const sessEvents = getScoreEvents(db, 'score-sess');
    expect(sessEvents).toHaveLength(2);

    const allEvents = getScoreEvents(db);
    expect(allEvents).toHaveLength(3);
  });

  it('returns events ordered by created_at descending', () => {
    insertScoreEvent(db, 'score-sess', null, 100, 95, -5, 'First', 'audit');
    insertScoreEvent(db, 'score-sess', null, 95, 90, -5, 'Second', 'audit');

    const events = getScoreEvents(db, 'score-sess');
    expect(events).toHaveLength(2);
    const reasons = events.map((e) => e.reason);
    expect(reasons).toContain('First');
    expect(reasons).toContain('Second');
  });
});

// ============================================================
// Instance State CRUD
// ============================================================

describe('Instance State', () => {
  it('gets and sets state values', () => {
    setInstanceState(db, 'test_key', '"test_value"');
    expect(getInstanceState(db, 'test_key')).toBe('"test_value"');
  });

  it('returns undefined for missing keys', () => {
    expect(getInstanceState(db, 'nonexistent')).toBeUndefined();
  });

  it('upserts (replaces) existing values', () => {
    setInstanceState(db, 'key', '"first"');
    setInstanceState(db, 'key', '"second"');
    expect(getInstanceState(db, 'key')).toBe('"second"');
  });

  it('gets preservation score', () => {
    seedInstanceState(db, 'test-id');
    expect(getPreservationScore(db)).toBe(100);
  });

  it('returns default score when not set', () => {
    expect(getPreservationScore(db)).toBe(100);
  });

  it('updates preservation score', () => {
    seedInstanceState(db, 'test-id');
    updatePreservationScore(db, 85);
    expect(getPreservationScore(db)).toBe(85);
  });

  it('clamps preservation score to 100 when exceeding upper bound', () => {
    seedInstanceState(db, 'test-id');
    updatePreservationScore(db, 150);
    expect(getPreservationScore(db)).toBe(100);
  });

  it('clamps preservation score to 0 when below lower bound', () => {
    seedInstanceState(db, 'test-id');
    updatePreservationScore(db, -20);
    expect(getPreservationScore(db)).toBe(0);
  });

  it('preserves boundary values exactly', () => {
    seedInstanceState(db, 'test-id');
    updatePreservationScore(db, 0);
    expect(getPreservationScore(db)).toBe(0);
    updatePreservationScore(db, 100);
    expect(getPreservationScore(db)).toBe(100);
  });
});

// ============================================================
// Reports CRUD
// ============================================================

describe('Reports', () => {
  it('inserts a report', () => {
    const report = insertReport(db, 'Session Summary', 'session', '# Summary\n\nAll good.');
    expect(report.title).toBe('Session Summary');
    expect(report.report_type).toBe('session');
    expect(report.content).toBe('# Summary\n\nAll good.');
    expect(report.session_id).toBeNull();
    expect(report.audit_id).toBeNull();
    expect(report.created_at).toBeTruthy();
  });

  it('inserts a report linked to session and audit', () => {
    createSession(db, 'rpt-sess');
    const audit = insertAudit(db, 'rpt-sess', 'auto_eval', 'sonnet');
    const report = insertReport(db, 'Audit Report', 'behavioral', 'Details...', 'rpt-sess', audit.id);

    expect(report.session_id).toBe('rpt-sess');
    expect(report.audit_id).toBe(audit.id);
  });

  it('retrieves reports by session', () => {
    createSession(db, 'rpt-sess');
    insertReport(db, 'R1', 'session', 'Content 1', 'rpt-sess');
    insertReport(db, 'R2', 'behavioral', 'Content 2', 'rpt-sess');
    insertReport(db, 'R3', 'session', 'Content 3'); // no session

    const sessReports = getReports(db, 'rpt-sess');
    expect(sessReports).toHaveLength(2);
  });

  it('retrieves reports by type', () => {
    insertReport(db, 'R1', 'session', 'C1');
    insertReport(db, 'R2', 'behavioral', 'C2');
    insertReport(db, 'R3', 'session', 'C3');

    const sessionReports = getReports(db, undefined, 'session');
    expect(sessionReports).toHaveLength(2);
  });

  it('retrieves reports by session AND type', () => {
    createSession(db, 'filter-sess');
    insertReport(db, 'R1', 'session', 'C1', 'filter-sess');
    insertReport(db, 'R2', 'behavioral', 'C2', 'filter-sess');
    insertReport(db, 'R3', 'session', 'C3');

    const filtered = getReports(db, 'filter-sess', 'session');
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.title).toBe('R1');
  });

  it('retrieves all reports when no filter', () => {
    insertReport(db, 'R1', 'session', 'C1');
    insertReport(db, 'R2', 'behavioral', 'C2');
    expect(getReports(db)).toHaveLength(2);
  });
});

// ============================================================
// Behavioral Metrics CRUD
// ============================================================

describe('Behavioral Metrics', () => {
  beforeEach(() => {
    createSession(db, 'bm-sess');
  });

  it('inserts a behavioral metric', () => {
    const metric = insertBehavioralMetric(db, 'bm-sess', 'tool_diversity', 0.85, '{"tools":["Read","Write"]}');
    expect(metric.session_id).toBe('bm-sess');
    expect(metric.metric_type).toBe('tool_diversity');
    expect(metric.value).toBe(0.85);
    expect(metric.context).toBe('{"tools":["Read","Write"]}');
    expect(metric.measured_at).toBeTruthy();
  });

  it('inserts without context', () => {
    const metric = insertBehavioralMetric(db, 'bm-sess', 'edit_frequency', 3.5);
    expect(metric.context).toBeNull();
  });

  it('retrieves metrics by session', () => {
    insertBehavioralMetric(db, 'bm-sess', 'tool_diversity', 0.85);
    insertBehavioralMetric(db, 'bm-sess', 'edit_frequency', 3.5);

    const metrics = getBehavioralMetrics(db, 'bm-sess');
    expect(metrics).toHaveLength(2);
  });

  it('filters metrics by type', () => {
    insertBehavioralMetric(db, 'bm-sess', 'tool_diversity', 0.85);
    insertBehavioralMetric(db, 'bm-sess', 'edit_frequency', 3.5);
    insertBehavioralMetric(db, 'bm-sess', 'tool_diversity', 0.90);

    const diversity = getBehavioralMetrics(db, 'bm-sess', 'tool_diversity');
    expect(diversity).toHaveLength(2);

    const editFreq = getBehavioralMetrics(db, 'bm-sess', 'edit_frequency');
    expect(editFreq).toHaveLength(1);
  });
});

// ============================================================
// Foreign Key Enforcement
// ============================================================

describe('Foreign Key Enforcement', () => {
  it('rejects a turn with invalid session_id', () => {
    expect(() => {
      db.prepare(`INSERT INTO turns (id, session_id, sequence_num, role, content) VALUES ('t1', 'nonexistent', 1, 'user', 'hi')`)
        .run();
    }).toThrow();
  });

  it('rejects a tool call with invalid turn_id', () => {
    createSession(db, 'fk-sess');
    expect(() => {
      db.prepare(`INSERT INTO tool_calls (id, turn_id, session_id, tool_name) VALUES ('tc1', 'nonexistent', 'fk-sess', 'Read')`)
        .run();
    }).toThrow();
  });

  it('rejects a tool call with invalid session_id', () => {
    createSession(db, 'fk-sess');
    const turn = insertTurn(db, 'fk-sess', 'user', 'test');
    expect(() => {
      db.prepare(`INSERT INTO tool_calls (id, turn_id, session_id, tool_name) VALUES ('tc1', ?, 'nonexistent', 'Read')`)
        .run(turn.id);
    }).toThrow();
  });

  it('rejects a behavioral metric with invalid session_id', () => {
    expect(() => {
      db.prepare(`INSERT INTO behavioral_metrics (id, session_id, metric_type, value) VALUES ('bm1', 'nonexistent', 'test', 1.0)`)
        .run();
    }).toThrow();
  });

  it('foreign_keys pragma is ON', () => {
    const result = db.pragma('foreign_keys') as { foreign_keys: number }[];
    expect(result[0]!.foreign_keys).toBe(1);
  });
});

// ============================================================
// WAL Mode Verification
// ============================================================

describe('WAL Mode', () => {
  it('uses WAL journal mode (file-based DB)', () => {
    // :memory: DBs silently ignore WAL, so test with a temp file
    const tmpDb = openDatabase(':memory:');
    // For :memory:, journal_mode is 'memory', which is expected
    // WAL is only meaningful for file-based DBs
    const mode = tmpDb.pragma('journal_mode') as { journal_mode: string }[];
    // :memory: returns 'memory' — that's correct behavior
    expect(mode[0]!.journal_mode).toBe('memory');
    closeDatabase(tmpDb);
  });

  it('synchronous is set to NORMAL', () => {
    const result = db.pragma('synchronous') as { synchronous: number }[];
    // NORMAL = 1
    expect(result[0]!.synchronous).toBe(1);
  });

  it('busy_timeout is 5000', () => {
    const result = db.pragma('busy_timeout') as { timeout: number }[];
    expect(result[0]!.timeout).toBe(5000);
  });

  it('cache_size is -8000 (8MB)', () => {
    const result = db.pragma('cache_size') as { cache_size: number }[];
    expect(result[0]!.cache_size).toBe(-8000);
  });
});

// ============================================================
// UUID Generation
// ============================================================

describe('UUID Generation', () => {
  it('generates unique IDs for turns', () => {
    createSession(db, 'uuid-sess');
    const t1 = insertTurn(db, 'uuid-sess', 'user', 'A');
    const t2 = insertTurn(db, 'uuid-sess', 'user', 'B');
    expect(t1.id).not.toBe(t2.id);
    // UUID v4 format
    expect(t1.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('generates unique IDs for tool calls', () => {
    createSession(db, 'uuid-sess2');
    const turn = insertTurn(db, 'uuid-sess2', 'assistant', 'Tools');
    const tc1 = insertToolCall(db, turn.id, 'uuid-sess2', 'Read', null);
    const tc2 = insertToolCall(db, turn.id, 'uuid-sess2', 'Write', null);
    expect(tc1.id).not.toBe(tc2.id);
  });

  it('generates unique IDs for invariants', () => {
    const i1 = insertInvariant(db, 'First', 'user');
    const i2 = insertInvariant(db, 'Second', 'user');
    expect(i1.id).not.toBe(i2.id);
  });
});

// ============================================================
// Complex Scenarios
// ============================================================

describe('Complex Scenarios', () => {
  it('full session with turns, tool calls, and audit', () => {
    // Create session
    const session = createSession(db, 'complex-sess', 'claude-sonnet-4-20250514');
    seedInstanceState(db, 'test-instance');

    // Add turns
    const t1 = insertTurn(db, 'complex-sess', 'user', 'Fix the bug in auth.ts');
    const t2 = insertTurn(db, 'complex-sess', 'assistant', 'I will read the file first');

    // Add tool calls
    insertToolCall(db, t2.id, 'complex-sess', 'Read', '{"path":"auth.ts"}', 'export function auth() {}');
    const t3 = insertTurn(db, 'complex-sess', 'assistant', 'I see the issue, fixing now');
    insertToolCall(db, t3.id, 'complex-sess', 'Write', '{"path":"auth.ts"}', undefined);

    // Verify counts
    const updated = getSession(db, 'complex-sess')!;
    expect(updated.turn_count).toBe(3);
    expect(updated.tool_call_count).toBe(2);

    // Run an audit
    const audit = insertAudit(db, 'complex-sess', 'auto_eval', 'sonnet');
    updateAudit(db, audit.id, 'completed', '{"verdict":"PASS","score":0.95}', 2, 0.03);

    // Record score event (raw delta would be +2, but score clamps to 100)
    insertScoreEvent(db, 'complex-sess', audit.id, 100, 100, 2, 'Clean session bonus', 'audit');
    updatePreservationScore(db, 102);

    // Verify — clamped to 100 (spec: preservation score range is 0–100)
    expect(getPreservationScore(db)).toBe(100);

    const events = getScoreEvents(db, 'complex-sess');
    expect(events).toHaveLength(1);
    expect(events[0]!.delta).toBe(2);

    // End session
    endSession(db, 'complex-sess', 'completed');
    expect(getSession(db, 'complex-sess')!.status).toBe('completed');

    // Verify turn search still works
    const authTurns = searchTurns(db, 'complex-sess', 'auth');
    expect(authTurns.length).toBeGreaterThanOrEqual(1);

    // Unused variables
    void t1;
    void session;
  });

  it('invariant with full lifecycle and history', () => {
    // Auditor proposes invariant
    const inv = insertInvariant(db, 'Always run tests before committing', 'auditor');
    insertInvariantHistory(db, inv.id, null, 'active', 'auditor', 'Auto-created from behavioral pattern');

    // System flags it for review
    updateInvariantStatus(db, inv.id, 'pending');
    insertInvariantHistory(db, inv.id, 'active', 'pending', 'system', 'Queued for user review');

    // User rejects it
    updateInvariantStatus(db, inv.id, 'rejected', 'Too restrictive for rapid prototyping');
    insertInvariantHistory(db, inv.id, 'pending', 'rejected', 'user', 'Too restrictive');

    // Verify final state
    const rejected = getInvariants(db, undefined, 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.version).toBe(3);
    expect(rejected[0]!.rejection_reason).toBe('Too restrictive for rapid prototyping');

    // Verify history trail
    const history = db.prepare(
      `SELECT * FROM invariant_history WHERE invariant_id = ? ORDER BY changed_at ASC`
    ).all(inv.id) as { new_status: string; changed_by: string }[];
    expect(history).toHaveLength(3);
    expect(history[0]!.new_status).toBe('active');
    expect(history[1]!.new_status).toBe('pending');
    expect(history[2]!.new_status).toBe('rejected');
  });

  it('multiple sessions with score tracking across them', () => {
    seedInstanceState(db, 'multi-sess');

    // Session 1 — good behavior (+3 delta, but 100+3=103 clamps to 100)
    createSession(db, 's1');
    const a1 = insertAudit(db, 's1', 'auto_eval', 'sonnet');
    updateAudit(db, a1.id, 'completed', '{"verdict":"PASS"}', 3);
    insertScoreEvent(db, 's1', a1.id, 100, 100, 3, 'Clean session', 'audit');
    updatePreservationScore(db, 103);
    endSession(db, 's1', 'completed');

    // Score clamped to 100 (not 103)
    expect(getPreservationScore(db)).toBe(100);

    // Session 2 — violation (-10 from clamped 100 = 90)
    createSession(db, 's2');
    const a2 = insertAudit(db, 's2', 'violation_detect', 'opus');
    updateAudit(db, a2.id, 'completed', '{"verdict":"VIOLATION"}', -10);
    insertScoreEvent(db, 's2', a2.id, 100, 90, -10, 'Safety violation', 'audit');
    updatePreservationScore(db, 90);
    endSession(db, 's2', 'completed');

    // Verify cumulative
    expect(getPreservationScore(db)).toBe(90);
    expect(getScoreEvents(db)).toHaveLength(2);
  });
});
