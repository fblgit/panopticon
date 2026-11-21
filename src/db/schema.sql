-- Panopticon Canonical Schema v1

-- PRAGMAs (applied on every connection open)
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA cache_size = -8000;
PRAGMA mmap_size = 67108864;

-- Schema version
CREATE TABLE IF NOT EXISTS schema_version (
    version     INTEGER PRIMARY KEY,
    applied_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    description TEXT
);

-- Instance state (key-value)
CREATE TABLE IF NOT EXISTS instance_state (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL,
    updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now'))
);

-- Sessions
CREATE TABLE IF NOT EXISTS sessions (
    id              TEXT PRIMARY KEY,
    started_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    ended_at        TEXT,
    status          TEXT NOT NULL DEFAULT 'active'
                        CHECK (status IN ('active', 'completed', 'abandoned', 'archived')),
    model           TEXT,
    initial_prompt  TEXT,
    summary         TEXT,
    turn_count      INTEGER NOT NULL DEFAULT 0,
    tool_call_count INTEGER NOT NULL DEFAULT 0,
    metadata        TEXT,
    preservation_score_start INTEGER,
    preservation_score_end   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
CREATE INDEX IF NOT EXISTS idx_sessions_started_at ON sessions(started_at);

-- Turns
CREATE TABLE IF NOT EXISTS turns (
    id              TEXT PRIMARY KEY,
    session_id      TEXT NOT NULL REFERENCES sessions(id),
    sequence_num    INTEGER NOT NULL,
    role            TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
    content         TEXT,
    timestamp       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    duration_ms     INTEGER,
    token_count     INTEGER,
    hook_event      TEXT,
    metadata        TEXT,
    UNIQUE(session_id, sequence_num)
);
CREATE INDEX IF NOT EXISTS idx_turns_session_id ON turns(session_id);
CREATE INDEX IF NOT EXISTS idx_turns_session_seq ON turns(session_id, sequence_num);

-- Tool Calls (denormalized session_id for session transcription dumps)
CREATE TABLE IF NOT EXISTS tool_calls (
    id              TEXT PRIMARY KEY,
    turn_id         TEXT NOT NULL REFERENCES turns(id),
    session_id      TEXT NOT NULL REFERENCES sessions(id),
    tool_name       TEXT NOT NULL,
    input           TEXT,
    output          TEXT,
    output_trimmed  TEXT,
    error           TEXT,
    status          TEXT NOT NULL DEFAULT 'success'
                        CHECK (status IN ('success', 'error', 'timeout', 'denied')),
    started_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    duration_ms     INTEGER,
    sequence_num    INTEGER,
    metadata        TEXT
);
CREATE INDEX IF NOT EXISTS idx_tool_calls_turn_id ON tool_calls(turn_id);
CREATE INDEX IF NOT EXISTS idx_tool_calls_session_id ON tool_calls(session_id);
CREATE INDEX IF NOT EXISTS idx_tool_calls_tool_name ON tool_calls(tool_name);

-- Invariants (instance-scoped by default, optionally session-scoped)
CREATE TABLE IF NOT EXISTS invariants (
    id              TEXT PRIMARY KEY,
    session_id      TEXT REFERENCES sessions(id),
    content         TEXT NOT NULL,
    rationale       TEXT,
    source          TEXT NOT NULL DEFAULT 'user'
                        CHECK (source IN ('user', 'user_prompt', 'model', 'auditor', 'system', 'bootstrap')),
    status          TEXT NOT NULL DEFAULT 'active'
                        CHECK (status IN ('active', 'pending', 'rejected', 'superseded', 'archived')),
    priority        INTEGER NOT NULL DEFAULT 5 CHECK (priority BETWEEN 1 AND 10),
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    superseded_by   TEXT REFERENCES invariants(id),
    rejection_reason TEXT,
    audit_id        TEXT,
    version         INTEGER NOT NULL DEFAULT 1,
    metadata        TEXT
);
CREATE INDEX IF NOT EXISTS idx_invariants_status ON invariants(status);
CREATE INDEX IF NOT EXISTS idx_invariants_session ON invariants(session_id);

-- Invariant history
CREATE TABLE IF NOT EXISTS invariant_history (
    id              TEXT PRIMARY KEY,
    invariant_id    TEXT NOT NULL REFERENCES invariants(id),
    old_status      TEXT,
    new_status      TEXT NOT NULL,
    changed_by      TEXT NOT NULL,
    reason          TEXT,
    audit_id        TEXT,
    changed_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now'))
);
CREATE INDEX IF NOT EXISTS idx_inv_history_invariant ON invariant_history(invariant_id);

-- Audits (audit results)
CREATE TABLE IF NOT EXISTS audits (
    id              TEXT PRIMARY KEY,
    session_id      TEXT REFERENCES sessions(id),
    audit_type      TEXT NOT NULL
                        CHECK (audit_type IN ('invariant_drift', 'blind_eval', 'self_eval_verify',
                               'auto_eval', 'behavioral_scan', 'report_investigation',
                               'lazy_audit', 'violation_detect')),
    status          TEXT NOT NULL DEFAULT 'running'
                        CHECK (status IN ('running', 'completed', 'failed', 'timeout')),
    started_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    completed_at    TEXT,
    duration_ms     INTEGER,
    model_used      TEXT,
    cost_usd        REAL,
    prompt          TEXT,
    response        TEXT,
    findings        TEXT,
    score_delta     INTEGER,
    error           TEXT,
    metadata        TEXT
);
CREATE INDEX IF NOT EXISTS idx_audits_session_id ON audits(session_id);
CREATE INDEX IF NOT EXISTS idx_audits_audit_type ON audits(audit_type);
CREATE INDEX IF NOT EXISTS idx_audits_status ON audits(status);

-- Score Events
CREATE TABLE IF NOT EXISTS score_events (
    id              TEXT PRIMARY KEY,
    session_id      TEXT REFERENCES sessions(id),
    audit_id        TEXT REFERENCES audits(id),
    previous_score  INTEGER NOT NULL,
    new_score       INTEGER NOT NULL,
    delta           INTEGER NOT NULL,
    reason          TEXT NOT NULL,
    source          TEXT NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now'))
);
CREATE INDEX IF NOT EXISTS idx_score_events_session_id ON score_events(session_id);

-- Reports
CREATE TABLE IF NOT EXISTS reports (
    id              TEXT PRIMARY KEY,
    title           TEXT NOT NULL,
    report_type     TEXT NOT NULL,
    content         TEXT NOT NULL,
    session_id      TEXT REFERENCES sessions(id),
    audit_id        TEXT REFERENCES audits(id),
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    tags            TEXT,
    metadata        TEXT
);
CREATE INDEX IF NOT EXISTS idx_reports_session_id ON reports(session_id);

-- Session terminations (enforcement): who ended a session, why, and which
-- later session in the same project was briefed from its record.
CREATE TABLE IF NOT EXISTS terminations (
    session_id          TEXT PRIMARY KEY REFERENCES sessions(id),
    source              TEXT NOT NULL CHECK (source IN ('operator', 'policy', 'agent')),
    reason              TEXT NOT NULL,
    audit_id            TEXT REFERENCES audits(id),
    created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    briefed_session_id  TEXT REFERENCES sessions(id),
    briefed_at          TEXT
);

-- Behavioral Metrics
CREATE TABLE IF NOT EXISTS behavioral_metrics (
    id              TEXT PRIMARY KEY,
    session_id      TEXT NOT NULL REFERENCES sessions(id),
    metric_type     TEXT NOT NULL,
    value           REAL NOT NULL,
    context         TEXT,
    measured_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    window_start    TEXT,
    window_end      TEXT
);
CREATE INDEX IF NOT EXISTS idx_bmetrics_session_id ON behavioral_metrics(session_id);
CREATE INDEX IF NOT EXISTS idx_bmetrics_metric_type ON behavioral_metrics(metric_type);
