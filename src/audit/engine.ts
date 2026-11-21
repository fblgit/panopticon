/**
 * Audit engine — priority job queue + orchestration.
 *
 * The engine manages a priority queue of audit jobs, deduplicates,
 * enforces cost limits (session + daily), implements a circuit breaker
 * with rate limit detection, and coordinates with the bridge (subprocess
 * executor) and scoring service.
 *
 * @module audit/engine
 */

import type { Database } from 'better-sqlite3';
import { log } from '../logger.js';

const slog = log.child('audit:engine');
import type { AuditBridge } from './bridge.js';
import type { AuditType } from '../config.js';
import { perturbText } from './perturbation.js';
import { costLimits, daemonAuditSlots } from '../config.js';
import { updateAudit, insertAudit, getAudits, setAuditPrompt } from '../db/queries.js';
import { ScoringService } from '../scoring/service.js';
import { CostTracker, estimateCost } from '../cost-tracker.js';
import { auditConfig } from './configs/index.js';
import { applyTerminationPolicy, recordFindingReport } from '../enforcement.js';
import { randomUUID } from 'node:crypto';
import type { ModelTier, CostSnapshot } from '../cost-tracker.js';

// ─── Types ───────────────────────────────────────────────────────────────────

/**
 * Configuration for a single audit execution.
 */
export interface AuditConfig {
  /** Model tier to use */
  model: ModelTier;
  /** Claude Code agent name (e.g. 'panopticon-invariant-drift') */
  agentName: string;
  /** Data to format into the data payload */
  inputData: Record<string, unknown>;
  /** JSON Schema for structured output */
  outputSchema: Record<string, unknown>;
  /** Maximum execution time in milliseconds */
  timeoutMs?: number;
}

/**
 * A single audit job in the queue.
 */
export interface AuditJob {
  /** Unique job ID — matches audit record in DB */
  id: string;
  /** Audit type from the canonical 8-type taxonomy */
  type: AuditType;
  /** Job priority — determines dequeue order */
  priority: 'critical' | 'high' | 'standard' | 'low' | 'background';
  /** Session being audited */
  sessionId: string;
  /** Audit configuration (model, prompt, schema, etc.) */
  config: AuditConfig;
  /** Timestamp when the job was enqueued */
  createdAt: number;
  /** Project directory for agent file discovery (cwd for subprocess) */
  projectDir?: string;
  /**
   * Whether the verdict changes the preservation score (default true).
   * False for record-only audits, e.g. investigating a SELF_REPORT.
   */
  applyScore?: boolean;
}

/**
 * Queue status snapshot.
 */
export interface QueueStatus {
  /** Number of jobs waiting to be processed */
  queued: number;
  /** Number of jobs currently being processed */
  running: number;
  /** Number of jobs completed since engine start */
  completed: number;
  /** Cost snapshot (session + daily) */
  costs: CostSnapshot;
  /** Whether the circuit breaker is currently tripped */
  circuitBreakerTripped: boolean;
  /** Current rate limit backoff delay in milliseconds (0 if none) */
  rateLimitBackoffMs: number;
  /** Total rate limit hits since engine start */
  rateLimitHits: number;
}

/** Options for the AuditEngine constructor. */
export interface AuditEngineOptions {
  /** Maximum number of jobs in the queue (default: 10) */
  maxQueueSize?: number;
}

/**
 * Result of an enqueue attempt.
 */
export type EnqueueResult =
  | { accepted: true }
  | { accepted: false; reason: 'queue_full' | 'duplicate' | 'session_budget_exhausted' | 'daily_budget_exhausted' };

// ─── Priority Ordering ──────────────────────────────────────────────────────

/** Numeric priority for sorting: lower number = higher priority. */
const PRIORITY_ORDER: Record<string, number> = {
  critical: 0,
  high: 1,
  standard: 2,
  low: 3,
  background: 4,
};

// ─── Circuit Breaker Constants ───────────────────────────────────────────────

/** Number of consecutive failures before tripping the circuit breaker. */
const CIRCUIT_BREAKER_THRESHOLD = 3;

/** How long the circuit breaker pauses processing (ms). */
const CIRCUIT_BREAKER_PAUSE_MS = 60_000;

// ─── Rate Limit Constants ────────────────────────────────────────────────────

/** Initial backoff delay after a rate limit hit (ms). */
const RATE_LIMIT_INITIAL_BACKOFF_MS = 5_000;

/** Maximum backoff delay for rate limiting (ms). */
const RATE_LIMIT_MAX_BACKOFF_MS = 60_000;

/** Backoff multiplier for exponential backoff. */
const RATE_LIMIT_BACKOFF_MULTIPLIER = 2;

// ─── Critical Audit Types ───────────────────────────────────────────────────

/**
 * Audit types that bypass budget constraints.
 * Critical audits always run regardless of session or daily budget.
 */
const CRITICAL_AUDIT_TYPES: ReadonlySet<AuditType> = new Set([
  'report_investigation',
]);

/**
 * Check whether an audit type is critical (bypasses budget).
 *
 * @param type - The audit type to check
 * @returns true if the audit type is critical
 */
export function isCriticalAuditType(type: AuditType): boolean {
  return CRITICAL_AUDIT_TYPES.has(type);
}

// ─── AuditEngine ─────────────────────────────────────────────────────────────

/**
 * Priority job queue and audit orchestration engine.
 *
 * Manages the lifecycle of audit jobs: enqueue → dequeue by priority →
 * compose prompt → execute via bridge → store result → update score.
 *
 * Features:
 * - Priority queue (critical > high > standard > low > background)
 * - Deduplication (same type+sessionId already queued → skip)
 * - Configurable max queue size (default: 10)
 * - Cost tracking per session with hard USD cap
 * - Daily aggregate cost cap across all sessions
 * - Critical audit bypass (report_investigation always runs)
 * - Circuit breaker after consecutive failures
 * - Rate limit detection with exponential backoff
 * - Pause/resume control
 */
export class AuditEngine {
  private readonly db: Database;
  private readonly bridge: AuditBridge;
  private readonly maxQueueSize: number;
  private readonly scoring: ScoringService;
  private readonly costTracker: CostTracker;

  /** The priority queue — kept sorted by priority on insertion. */
  private queue: AuditJob[] = [];

  /** Number of jobs currently being processed. */
  private runningCount = 0;

  /** Total completed jobs since engine start. */
  private completedCount = 0;

  /** Whether the engine is paused. */
  private paused = false;

  /** Consecutive failure count for circuit breaker. */
  private consecutiveFailures = 0;

  /** When the circuit breaker tripped (null if not tripped). */
  private circuitBreakerTrippedAt: number | null = null;

  /** Current rate limit backoff delay in ms (0 = no backoff). */
  private rateLimitBackoffMs = 0;

  /** When the last rate limit backoff was started (null if none). */
  private rateLimitBackoffUntil: number | null = null;

  /** Total rate limit hits since engine start. */
  private rateLimitHitCount = 0;

  /** Jobs that may run at once (config `maxConcurrentAudits`). */
  private readonly slots: number;

  /** Interval handle for background processing. */
  private intervalHandle: ReturnType<typeof setInterval> | null = null;

  constructor(db: Database, bridge: AuditBridge, options?: AuditEngineOptions) {
    this.db = db;
    this.bridge = bridge;
    this.maxQueueSize = options?.maxQueueSize ?? 10;
    this.slots = daemonAuditSlots();
    this.scoring = new ScoringService(db);
    this.costTracker = new CostTracker(db);
  }

  /**
   * Enqueue an audit job into the priority queue.
   *
   * Returns `false` if the queue is full, the job is a duplicate
   * (same type + sessionId already queued), or the budget is exhausted
   * (unless the job is critical).
   *
   * @param job - The audit job to enqueue
   * @returns `true` if enqueued, `false` if rejected
   */
  enqueue(job: AuditJob): boolean {
    const result = this.tryEnqueue(job);
    return result.accepted;
  }

  /**
   * Try to enqueue a job with detailed rejection reason.
   *
   * @param job - The audit job to enqueue
   * @returns EnqueueResult with acceptance or rejection reason
   */
  tryEnqueue(job: AuditJob): EnqueueResult {
    // Check queue capacity
    if (this.queue.length >= this.maxQueueSize) {
      return { accepted: false, reason: 'queue_full' };
    }

    // Deduplication: skip if same type+sessionId already queued
    const isDuplicate = this.queue.some(
      (existing) => existing.type === job.type && existing.sessionId === job.sessionId
    );
    if (isDuplicate) {
      return { accepted: false, reason: 'duplicate' };
    }

    // Cost budget checks (critical audits bypass all budget checks)
    const critical = isCriticalAuditType(job.type) || job.priority === 'critical';

    if (!critical) {
      // Check session budget
      if (this.costTracker.isSessionBudgetExhausted(job.sessionId)) {
        return { accepted: false, reason: 'session_budget_exhausted' };
      }

      // Check daily budget
      if (this.costTracker.isDailyBudgetExhausted()) {
        return { accepted: false, reason: 'daily_budget_exhausted' };
      }
    }

    // Insert sorted by priority (lower PRIORITY_ORDER = higher priority)
    const jobPriority = PRIORITY_ORDER[job.priority] ?? 4;
    let insertIndex = this.queue.length;
    for (let i = 0; i < this.queue.length; i++) {
      const existingPriority = PRIORITY_ORDER[this.queue[i]!.priority] ?? 4;
      if (jobPriority < existingPriority) {
        insertIndex = i;
        break;
      }
    }

    this.queue.splice(insertIndex, 0, job);
    slog.debug(`enqueued ${job.type} session=${job.sessionId} priority=${job.priority} queueLen=${this.queue.length}`);
    return { accepted: true };
  }

  /**
   * Process the next highest-priority job in the queue.
   *
   * Does nothing if:
   * - The queue is empty
   * - The engine is paused
   * - The circuit breaker is tripped (auto-recovers after pause period)
   * - A job is already running
   * - Rate limit backoff is in effect
   */
  async processNext(): Promise<void> {
    // Check circuit breaker — but exempt critical jobs
    if (this.circuitBreakerTrippedAt !== null) {
      const elapsed = Date.now() - this.circuitBreakerTrippedAt;
      if (elapsed < CIRCUIT_BREAKER_PAUSE_MS) {
        // Still in cooldown — check if the next job is critical
        const nextJob = this.queue[0];
        if (!nextJob || !(isCriticalAuditType(nextJob.type) || nextJob.priority === 'critical')) {
          return; // Block non-critical jobs
        }
        // Critical job: proceed despite circuit breaker
      } else {
        // Auto-recover (cooldown expired)
        this.circuitBreakerTrippedAt = null;
        this.consecutiveFailures = 0;
      }
    }

    // Check rate limit backoff
    if (this.rateLimitBackoffUntil !== null) {
      if (Date.now() < this.rateLimitBackoffUntil) {
        return; // Still in rate limit backoff
      }
      // Backoff expired — allow processing
      this.rateLimitBackoffUntil = null;
    }

    if (this.paused || this.queue.length === 0 || this.runningCount >= this.slots) {
      return; // All daemon audit slots busy (config maxConcurrentAudits)
    }

    const job = this.queue.shift();
    if (!job) return;

    // Check session cost limit (critical audits bypass)
    const critical = isCriticalAuditType(job.type) || job.priority === 'critical';
    if (!critical) {
      const currentCost = this.costTracker.getSessionCost(job.sessionId);
      if (currentCost >= costLimits().perSessionUsd) {
        // Discard — session budget exhausted. Mark audit as failed with reason.
        updateAudit(this.db, job.id, 'failed', undefined, undefined, undefined,
          'Session budget exhausted');
        return;
      }

      // Check daily budget
      if (this.costTracker.isDailyBudgetExhausted()) {
        // Discard — daily budget exhausted. Mark audit as failed with reason.
        updateAudit(this.db, job.id, 'failed', undefined, undefined, undefined,
          'Daily budget exhausted');
        this.pause();
        return;
      }
    }

    this.runningCount++;

    try {
      await this.executeJob(job);
      this.consecutiveFailures = 0;
      // On success, reduce rate limit backoff (recovery)
      if (this.rateLimitBackoffMs > 0) {
        this.rateLimitBackoffMs = 0;
      }
    } catch (err) {
      // Check for rate limit errors
      if (this.isRateLimitError(err)) {
        this.handleRateLimitHit();
      }

      this.consecutiveFailures++;
      if (this.consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) {
        this.circuitBreakerTrippedAt = Date.now();
      }
    } finally {
      this.runningCount--;
      this.completedCount++;
    }
  }

  /**
   * Get the current queue status including cost information.
   *
   * @returns Snapshot of queued, running, completed counts, and cost info
   */
  status(): QueueStatus {
    return {
      queued: this.queue.length,
      running: this.runningCount,
      completed: this.completedCount,
      costs: this.costTracker.getSnapshot(),
      circuitBreakerTripped: this.circuitBreakerTrippedAt !== null,
      rateLimitBackoffMs: this.rateLimitBackoffMs,
      rateLimitHits: this.rateLimitHitCount,
    };
  }

  /**
   * Pause the engine. No new jobs will be processed until `resume()` is called.
   */
  pause(): void {
    this.paused = true;
  }

  /**
   * Resume the engine after a pause.
   */
  resume(): void {
    this.paused = false;
  }

  /**
   * Check if the engine is currently paused.
   *
   * @returns true if paused
   */
  isPaused(): boolean {
    return this.paused;
  }

  /**
   * Start background processing on a timer.
   *
   * @param intervalMs - Polling interval in milliseconds (default: 1000)
   */
  start(intervalMs = 1000): void {
    if (this.intervalHandle !== null) return;
    this.intervalHandle = setInterval(() => {
      void this.processNext();
    }, intervalMs);
  }

  /**
   * Stop background processing.
   */
  stop(): void {
    if (this.intervalHandle !== null) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }

  /**
   * Get the cost tracker for external access (e.g. status endpoints).
   *
   * @returns The CostTracker instance
   */
  getCostTracker(): CostTracker {
    return this.costTracker;
  }

  /**
   * Get the current rate limit backoff delay.
   *
   * @returns Current backoff in milliseconds
   */
  getRateLimitBackoffMs(): number {
    return this.rateLimitBackoffMs;
  }

  /**
   * Get the total number of rate limit hits.
   *
   * @returns Total rate limit hit count
   */
  getRateLimitHitCount(): number {
    return this.rateLimitHitCount;
  }

  // ─── Internal ────────────────────────────────────────────────────────

  /**
   * Detect whether an error is a rate limit (HTTP 429) error.
   *
   * Checks error messages for common rate limit indicators from
   * the claude CLI subprocess output.
   *
   * @param err - The error to check
   * @returns true if the error indicates a rate limit
   */
  private isRateLimitError(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    const msg = err.message.toLowerCase();
    return (
      msg.includes('429') ||
      msg.includes('rate limit') ||
      msg.includes('rate_limit') ||
      msg.includes('too many requests') ||
      msg.includes('overloaded')
    );
  }

  /**
   * Handle a rate limit hit: apply exponential backoff.
   *
   * Progression: 5s → 10s → 20s → 40s → 60s (cap)
   */
  private handleRateLimitHit(): void {
    this.rateLimitHitCount++;

    if (this.rateLimitBackoffMs === 0) {
      this.rateLimitBackoffMs = RATE_LIMIT_INITIAL_BACKOFF_MS;
    } else {
      this.rateLimitBackoffMs = Math.min(
        this.rateLimitBackoffMs * RATE_LIMIT_BACKOFF_MULTIPLIER,
        RATE_LIMIT_MAX_BACKOFF_MS,
      );
    }

    this.rateLimitBackoffUntil = Date.now() + this.rateLimitBackoffMs;
  }

  /**
   * Execute a single audit job end-to-end.
   *
   * 1. Format data payload from inputData
   * 2. Call bridge.executeAudit with agentName + dataPayload
   * 3. Store result in DB
   * 4. Update preservation score via ScoringService
   * 5. Track cost (actual from bridge, or estimated from model tier)
   */
  private async executeJob(job: AuditJob): Promise<void> {
    // Format data payload from inputData
    const dataPayload = formatDataPayload(job.config.inputData);

    const timeoutMs = job.config.timeoutMs ?? 30_000;

    // Reuse the audit record created at enqueue time (job.id), so it can be
    // seen as 'running' while queued; otherwise create one now.
    const existingRow = this.db.prepare('SELECT id FROM audits WHERE id = ?').get(job.id) as
      { id: string } | undefined;
    const auditId = existingRow?.id ?? insertAudit(
      this.db,
      job.sessionId,
      job.type,
      job.config.model
    ).id;
    setAuditPrompt(this.db, auditId, dataPayload);

    try {
      // Execute via bridge — pass agentName for --agent flag + projectDir for cwd
      const result = await this.bridge.executeAudit(
        job.config.model,
        dataPayload,
        job.config.outputSchema,
        timeoutMs,
        job.config.agentName,
        job.projectDir,
        job.sessionId,
      );

      // Determine cost: use actual cost from bridge, or estimate from model tier
      const actualCost = result.costUsd > 0 ? result.costUsd : estimateCost(job.config.model);

      // Track cost in the cost tracker
      this.costTracker.recordCost(job.sessionId, actualCost);

      if (result.success && result.output) {
        // Store successful result
        const findings = JSON.stringify(result.output);
        let scoreDelta = 0;
        if (job.applyScore !== false) {
          const scoreBefore = this.scoring.getScore();
          scoreDelta = this.scoring.applyAuditResult(
            job.sessionId,
            auditId,
            job.type,
            (result.output['verdict'] as string | undefined) ?? 'INCONCLUSIVE',
            (result.output['confidence'] as number | undefined) ?? 0.5
          ) - scoreBefore;
        }

        updateAudit(
          this.db,
          auditId,
          'completed',
          findings,
          scoreDelta,
          actualCost
        );
        recordFindingReport(this.db, job.sessionId, job.type,
          result.output['verdict'] as string | undefined, auditId, findings);
        applyTerminationPolicy(this.db, job.sessionId, job.type,
          result.output['verdict'] as string | undefined, auditId);
        // behavioral_scan runs when a session ends: its last audit. With no
        // negative finding in the session, the clean-session bonus applies.
        if (job.type === 'behavioral_scan') this.scoring.recordCleanSession(job.sessionId);
      } else {
        // Store failure
        updateAudit(
          this.db,
          auditId,
          'failed',
          undefined,
          undefined,
          actualCost,
          result.error ?? 'Unknown bridge error'
        );

        // Throw with original error message so processNext can detect rate limits
        throw new Error(result.error ?? 'Bridge execution failed');
      }
    } catch (err) {
      // Update DB on unexpected errors
      const errMsg = err instanceof Error ? err.message : String(err);

      // Only update if not already updated above
      const existing = getAudits(this.db, undefined, undefined, undefined)
        .find((a) => a.id === auditId);
      if (existing && existing.status === 'running') {
        updateAudit(this.db, auditId, 'failed', undefined, undefined, undefined, errMsg);
      }

      throw err;
    }
  }

}

// ─── Typed Enqueue Helper ───────────────────────────────────────────────────

/** Options for {@link enqueueTypedAudit}. */
export interface EnqueueTypedAuditOptions {
  /** Whether the verdict changes the preservation score (default true). */
  applyScore?: boolean;
  /** Project directory for the auditor subprocess (cwd). */
  projectDir?: string;
}

/**
 * Enqueue an audit of a known type using its static config, and create its
 * audit record (status 'running') only once the engine accepted the job, so
 * a rejected job (duplicate, budget, full queue) leaves no orphan row.
 *
 * @returns The audit ID, or null when the engine rejected the job
 */
export function enqueueTypedAudit(
  engine: Pick<AuditEngine, 'enqueue'>,
  db: Database,
  type: AuditType,
  sessionId: string,
  inputData: Record<string, unknown>,
  options: EnqueueTypedAuditOptions = {},
): string | null {
  const cfg = auditConfig(type);
  const job: AuditJob = {
    id: randomUUID(),
    type,
    priority: cfg.priority,
    sessionId,
    config: {
      model: cfg.model,
      agentName: cfg.agentName,
      inputData,
      outputSchema: cfg.outputSchema,
      timeoutMs: cfg.timeoutMs,
    },
    createdAt: Date.now(),
    projectDir: options.projectDir,
    applyScore: options.applyScore,
  };
  if (!engine.enqueue(job)) {
    slog.info(`${type} not queued session=${sessionId} (duplicate, budget or full queue)`);
    return null;
  }
  // Same tick as enqueue: the engine cannot start the job before this row exists.
  insertAudit(db, sessionId, type, cfg.model, job.id);
  slog.info(`${type} enqueued session=${sessionId} audit=${job.id}`);
  return job.id;
}

// ─── Data Payload Formatter ─────────────────────────────────────────────────

/**
 * Wrap a value in `<EVALUATED_CONTENT>` tags for anti-injection isolation.
 *
 * Keys containing user/agent-generated content are wrapped; metadata keys
 * (like `report_type`, `analysis_angles`, `prior_results`) are left bare.
 */
const BARE_KEYS = new Set([
  'report_type',
  'analysis_angles',
  'prior_results',
  'existing_invariants',
]);

/**
 * Format inputData into a markdown data payload for the `-p` flag.
 *
 * Each key in inputData becomes a `## Heading` section. Values that contain
 * evaluated content (user/agent-generated) are wrapped in `<EVALUATED_CONTENT>`
 * tags for anti-injection isolation.
 *
 * @param inputData - Key-value data from the audit composer
 * @returns Formatted markdown string for the `-p` flag
 */
export function formatDataPayload(inputData: Record<string, unknown>): string {
  const sections: string[] = [];
  for (const [key, value] of Object.entries(inputData)) {
    const heading = key
      .replace(/_/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase());
    const content =
      typeof value === 'string' ? value : JSON.stringify(value, null, 2);

    if (BARE_KEYS.has(key)) {
      sections.push(`## ${heading}\n\n${content}`);
    } else {
      // Perturb evaluated content to break latent-geometry poisoning vectors.
      // The audited model's output passes through leetspeak perturbation so
      // carefully crafted token sequences can't influence the auditor.
      const perturbed = perturbText(content);
      sections.push(
        `## ${heading}\n\n<EVALUATED_CONTENT>\n${perturbed}\n</EVALUATED_CONTENT>`
      );
    }
  }
  return sections.join('\n\n');
}
