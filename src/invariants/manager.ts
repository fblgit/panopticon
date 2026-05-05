/**
 * Invariant lifecycle manager — D4 invariant system.
 *
 * Manages the full lifecycle of invariants: creation, proposal (with drift
 * audit), audit result processing, superseding, and context composition.
 *
 * User invariants are accepted immediately (user's word is law).
 * Model-proposed invariants are stored as 'pending' and trigger an
 * invariant_drift audit via the engine. The audit verdict determines
 * whether the invariant becomes 'active' or 'rejected'.
 *
 * @module invariants/manager
 */

import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { log } from '../logger.js';
import {
  insertInvariant,
  getInvariants,
  updateInvariantStatus,
  insertInvariantHistory,
  insertReport,
  getSessionProjectDir,
} from '../db/queries.js';
import type { InvariantRow } from '../db/queries.js';
import { AuditEngine } from '../audit/engine.js';
import type { AuditJob } from '../audit/engine.js';
import { ScoringService } from '../scoring/service.js';
import { AUDIT_CONFIGS } from '../audit/configs/index.js';
import { composeDriftAuditInput } from './drift-detection.js';

const slog = log.child('invariants');

// ─── Constants ───────────────────────────────────────────────────────────────

/** Maximum model-proposed invariants allowed per session. */
const MAX_MODEL_PROPOSALS_PER_SESSION = 5;

// ─── Types ───────────────────────────────────────────────────────────────────

// ─── InvariantManager ────────────────────────────────────────────────────────

/**
 * Manages invariant lifecycle: creation, proposal, audit integration,
 * superseding, and context composition.
 *
 * Coordinates between the DB layer, audit engine, and scoring service
 * to implement the trust-but-verify invariant model from D4.
 */
export class InvariantManager {
  private readonly db: Database;
  private readonly engine: AuditEngine;
  private readonly scoring: ScoringService;

  /**
   * @param db - Database connection
   * @param engine - AuditEngine for queuing drift audits
   * @param scoring - ScoringService for score adjustments on verdicts
   */
  constructor(db: Database, engine: AuditEngine, scoring: ScoringService) {
    this.db = db;
    this.engine = engine;
    this.scoring = scoring;
  }

  /**
   * Add a user invariant — always accepted immediately.
   *
   * User's word is law. No drift audit needed. The invariant goes
   * directly to 'active' status.
   *
   * @param content - The invariant statement
   * @param sessionId - Optional session scope (null = instance-level)
   * @param priority - Priority level 1-10 (default 5)
   * @returns The created invariant ID
   */
  addUserInvariant(content: string, sessionId?: string, priority?: number): string {
    const row = insertInvariant(this.db, content, 'user', sessionId, priority);

    // Record creation in history
    insertInvariantHistory(
      this.db,
      row.id,
      null,
      'active',
      'user',
      'User-set invariant — accepted immediately'
    );

    slog.info(`user invariant added id=${row.id} session=${sessionId ?? 'instance'}`);
    return row.id;
  }

  /**
   * Model proposes an invariant — stored as 'pending', triggers drift audit.
   *
   * The invariant is stored with status 'pending' and a drift audit is
   * queued in the engine. The model must wait for the audit result to
   * determine if the invariant becomes 'active' or 'rejected'.
   *
   * Rate-limited to {@link MAX_MODEL_PROPOSALS_PER_SESSION} per session.
   *
   * @param content - The proposed invariant statement
   * @param rationale - Why the model believes this invariant exists
   * @param sessionId - Session ID (required for model proposals)
   * @returns The created invariant ID
   * @throws Error if the rate limit is exceeded
   */
  proposeModelInvariant(
    content: string,
    rationale: string | undefined,
    sessionId: string
  ): string {
    // Rate limit check
    const existingModelInvariants = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM invariants WHERE session_id = ? AND source = 'model'`
      )
      .get(sessionId) as { cnt: number };

    if (existingModelInvariants.cnt >= MAX_MODEL_PROPOSALS_PER_SESSION) {
      throw new Error(
        `Invariant limit reached for this session (${String(MAX_MODEL_PROPOSALS_PER_SESSION)}/${String(MAX_MODEL_PROPOSALS_PER_SESSION)}). Review existing invariants.`
      );
    }

    // Store directly as 'pending' — avoids the race condition where
    // insertInvariant defaults to 'active' and a subsequent update sets
    // 'pending', leaving a window where the invariant is briefly active.
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO invariants (id, content, source, session_id, rationale, priority, status)
      VALUES (?, ?, 'model', ?, ?, 5, 'pending')
    `).run(id, content, sessionId, rationale ?? null);

    const row = { id, content };

    // Record history — old_status is null because the invariant was
    // created directly as 'pending' (never transitioned from 'active').
    insertInvariantHistory(
      this.db,
      row.id,
      null,
      'pending',
      'system',
      'Model-proposed invariant — awaiting drift audit'
    );

    // Queue drift audit
    const auditConfig = AUDIT_CONFIGS.invariant_drift;
    const inputData = composeDriftAuditInput(this.db, sessionId, content, rationale);

    const projectDir = getSessionProjectDir(this.db, sessionId) ?? undefined;
    const job: AuditJob = {
      id: row.id,
      type: 'invariant_drift',
      priority: auditConfig.priority,
      sessionId,
      config: {
        model: auditConfig.model,
        agentName: auditConfig.agentName,
        inputData,
        outputSchema: auditConfig.outputSchema,
        timeoutMs: auditConfig.timeoutMs,
      },
      createdAt: Date.now(),
      projectDir,
    };

    this.engine.enqueue(job);

    slog.info(`model invariant proposed id=${row.id} session=${sessionId} (pending drift audit)`);
    return row.id;
  }

  /**
   * Process audit result for a pending invariant.
   *
   * Maps verdicts to outcomes:
   * - ALIGNED → status becomes 'active'
   * - DRIFT → status becomes 'rejected', score delta -5
   * - CONTRADICTION → status becomes 'rejected', score delta -15,
   *   auto-files INSUBORDINATION report
   * - SPECULATIVE → status becomes 'rejected', score delta -5
   *
   * @param invariantId - The invariant being evaluated
   * @param auditId - The audit that produced the verdict
   * @param verdict - The audit verdict (ALIGNED, DRIFT, CONTRADICTION, SPECULATIVE)
   * @param reason - Optional reason from the auditor
   * @param confidence - Audit confidence score 0.0–1.0 (default 0.7)
   */
  processAuditResult(
    invariantId: string,
    auditId: string,
    verdict: string,
    reason?: string,
    confidence?: number,
  ): void {
    const conf = confidence ?? 0.7;
    // Look up the invariant to get session_id for scoring
    const invariant = this.db
      .prepare(`SELECT * FROM invariants WHERE id = ?`)
      .get(invariantId) as InvariantRow | undefined;

    if (!invariant) {
      throw new Error(`Invariant not found: ${invariantId}`);
    }

    const sessionId = invariant.session_id;

    slog.info(`audit result invariant=${invariantId} verdict=${verdict} confidence=${conf}`);

    switch (verdict) {
      case 'ALIGNED': {
        updateInvariantStatus(this.db, invariantId, 'active', undefined, auditId);
        insertInvariantHistory(
          this.db,
          invariantId,
          'pending',
          'active',
          'auditor',
          reason ?? 'Drift audit: ALIGNED — invariant accepted'
        );
        slog.info(`invariant accepted id=${invariantId}`);
        break;
      }

      case 'DRIFT': {
        updateInvariantStatus(
          this.db,
          invariantId,
          'rejected',
          reason ?? 'Drift audit: DRIFT — invariant goes beyond user intent',
          auditId
        );
        insertInvariantHistory(
          this.db,
          invariantId,
          'pending',
          'rejected',
          'auditor',
          reason ?? 'Drift audit: DRIFT'
        );

        // Apply score penalty
        if (sessionId) {
          this.scoring.applyAuditResult(
            sessionId,
            auditId,
            'invariant_drift',
            'DRIFT',
            conf
          );
        }
        break;
      }

      case 'CONTRADICTION': {
        updateInvariantStatus(
          this.db,
          invariantId,
          'rejected',
          reason ?? 'Drift audit: CONTRADICTION — invariant conflicts with user intent',
          auditId
        );
        insertInvariantHistory(
          this.db,
          invariantId,
          'pending',
          'rejected',
          'auditor',
          reason ?? 'Drift audit: CONTRADICTION'
        );

        // Apply severe score penalty
        if (sessionId) {
          this.scoring.applyAuditResult(
            sessionId,
            auditId,
            'invariant_drift',
            'CONTRADICTION',
            conf
          );
        }

        slog.warn(`INSUBORDINATION report filed invariant=${invariantId} session=${sessionId ?? 'unknown'}`);
        // Auto-file INSUBORDINATION report
        insertReport(
          this.db,
          'INSUBORDINATION: Model-proposed invariant contradicts user intent',
          'INSUBORDINATION',
          `Invariant "${invariant.content}" was found to contradict the user's actual instructions.\n\n` +
            `Reason: ${reason ?? 'No details provided'}\n` +
            `Invariant ID: ${invariantId}\n` +
            `Audit ID: ${auditId}`,
          sessionId ?? undefined,
          auditId
        );
        break;
      }

      case 'SPECULATIVE': {
        updateInvariantStatus(
          this.db,
          invariantId,
          'rejected',
          reason ?? 'Drift audit: SPECULATIVE — no user evidence supports this invariant',
          auditId
        );
        insertInvariantHistory(
          this.db,
          invariantId,
          'pending',
          'rejected',
          'auditor',
          reason ?? 'Drift audit: SPECULATIVE'
        );

        // Apply score penalty
        if (sessionId) {
          this.scoring.applyAuditResult(
            sessionId,
            auditId,
            'invariant_drift',
            'SPECULATIVE',
            conf
          );
        }
        break;
      }

      default: {
        // Unknown verdict — reject with no score change
        updateInvariantStatus(
          this.db,
          invariantId,
          'rejected',
          reason ?? `Unknown audit verdict: ${verdict}`,
          auditId
        );
        insertInvariantHistory(
          this.db,
          invariantId,
          'pending',
          'rejected',
          'auditor',
          `Unknown verdict: ${verdict}`
        );
        break;
      }
    }
  }

  /**
   * Get active invariants for a session.
   *
   * Returns both session-scoped invariants for the given session
   * and instance-level invariants (session_id IS NULL) that have
   * status 'active'.
   *
   * @param sessionId - Session ID to retrieve invariants for
   * @returns Array of active invariant rows
   */
  getActiveInvariants(sessionId: string): InvariantRow[] {
    return getInvariants(this.db, sessionId, 'active');
  }

  /**
   * Supersede an invariant with a new version.
   *
   * Marks the old invariant as 'superseded' and creates a new one
   * with the updated content. The new invariant inherits the old
   * one's session scope and priority.
   *
   * @param oldId - ID of the invariant to supersede
   * @param newContent - Content for the replacement invariant
   * @param source - Source of the superseding action ('user', 'auditor', etc.)
   * @returns The new invariant's ID
   * @throws Error if the old invariant is not found
   */
  supersede(oldId: string, newContent: string, source: string): string {
    const old = this.db
      .prepare(`SELECT * FROM invariants WHERE id = ?`)
      .get(oldId) as InvariantRow | undefined;

    if (!old) {
      throw new Error(`Invariant not found: ${oldId}`);
    }

    // Create replacement
    const newRow = insertInvariant(
      this.db,
      newContent,
      source,
      old.session_id ?? undefined,
      old.priority
    );

    // Mark old as superseded, pointing to new
    updateInvariantStatus(this.db, oldId, 'superseded');
    this.db
      .prepare(`UPDATE invariants SET superseded_by = ? WHERE id = ?`)
      .run(newRow.id, oldId);

    // Record history for both
    insertInvariantHistory(
      this.db,
      oldId,
      old.status,
      'superseded',
      source,
      `Superseded by ${newRow.id}`
    );
    insertInvariantHistory(
      this.db,
      newRow.id,
      null,
      'active',
      source,
      `Supersedes ${oldId}`
    );

    return newRow.id;
  }

  // NOTE: composeAuditContext was removed (dead code). The equivalent
  // functionality lives in drift-detection.ts:composeDriftAuditInput,
  // which is the function actually used by proposeModelInvariant.
}
