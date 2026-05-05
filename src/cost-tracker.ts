/**
 * Cost tracking service for Panopticon audit spending.
 *
 * Provides per-model cost estimation, session-level cost accumulation,
 * and daily aggregate cost tracking. Costs are estimated based on model
 * tier when actual cost data is unavailable.
 *
 * Cost model tiers (estimated per invocation):
 * - opus:   ~$0.50
 * - sonnet: ~$0.15
 * - haiku:  ~$0.03
 *
 * @module cost-tracker
 */

import type { Database } from 'better-sqlite3';
import { log } from './logger.js';
import { COST_LIMITS } from './config.js';

const slog = log.child('cost');

// ─── Types ───────────────────────────────────────────────────────────────────

/** Model tier for cost estimation. */
export type ModelTier = 'haiku' | 'sonnet' | 'opus';

/**
 * Snapshot of current cost state for display/API responses.
 */
export interface CostSnapshot {
  /** Total cost accumulated in the current session (USD). */
  sessionCostUsd: number;
  /** Total cost accumulated today across all sessions (UTC day). */
  dailyCostUsd: number;
  /** Remaining session budget (USD). */
  sessionBudgetRemainingUsd: number;
  /** Remaining daily budget (USD). */
  dailyBudgetRemainingUsd: number;
  /** Per-session cost cap (USD). */
  perSessionCapUsd: number;
  /** Daily cost cap (USD). */
  dailyCapUsd: number;
  /** Whether the session budget is exhausted. */
  sessionBudgetExhausted: boolean;
  /** Whether the daily budget is exhausted. */
  dailyBudgetExhausted: boolean;
}

// ─── Cost Estimation ─────────────────────────────────────────────────────────

/**
 * Estimated cost per audit invocation by model tier (USD).
 *
 * Based on convergence report operational cost model.
 */
const MODEL_COST_ESTIMATES: Record<ModelTier, number> = {
  opus: 0.50,
  sonnet: 0.15,
  haiku: 0.03,
};

/**
 * Get the estimated cost for a single audit invocation by model tier.
 *
 * @param model - The model tier
 * @returns Estimated cost in USD
 */
export function estimateCost(model: ModelTier): number {
  return MODEL_COST_ESTIMATES[model];
}

// ─── CostTracker ─────────────────────────────────────────────────────────────

/**
 * Tracks audit costs per session and per day.
 *
 * Session costs are seeded from the database on first access and then
 * accumulated in-memory for the remainder of the process lifetime.
 * This ensures that a process restart does not reset the session cost
 * counter, which would allow a session to bypass its per-session USD cap.
 *
 * Daily costs are computed from the database (audits table cost_usd column)
 * for persistence across restarts.
 */
export class CostTracker {
  private readonly db: Database;

  /** Accumulated cost per session (sessionId → USD spent). */
  private sessionCosts: Map<string, number> = new Map();

  /** Cached daily cost total, with the date it was computed for. */
  private dailyCostCache: { date: string; total: number } | null = null;

  constructor(db: Database) {
    this.db = db;
  }

  /**
   * Record a cost for a session.
   *
   * Seeds from the database on first access to avoid losing previously
   * persisted costs (e.g. after a process restart).
   *
   * @param sessionId - The session ID
   * @param costUsd - Cost in USD to add
   */
  recordCost(sessionId: string, costUsd: number): void {
    // Ensure we seed from DB before adding in-memory delta
    const prev = this.getSessionCost(sessionId);
    const newTotal = prev + costUsd;
    this.sessionCosts.set(sessionId, newTotal);
    // Invalidate daily cache since we've added cost
    this.dailyCostCache = null;
    slog.debug(`recorded $${costUsd.toFixed(3)} session=${sessionId} sessionTotal=$${newTotal.toFixed(3)}`);
  }

  /**
   * Get the accumulated cost for a session.
   *
   * On first access for a given session, queries the audits table to
   * seed the in-memory cache with any previously-recorded costs. This
   * ensures that a process restart does not reset the session cost
   * counter, preserving the per-session USD cap across restarts.
   *
   * @param sessionId - The session ID
   * @returns Cost in USD for the session
   */
  getSessionCost(sessionId: string): number {
    if (!this.sessionCosts.has(sessionId)) {
      // Seed from DB: sum all audit costs already recorded for this session
      const row = this.db.prepare(
        `SELECT COALESCE(SUM(cost_usd), 0) AS total FROM audits WHERE session_id = ?`
      ).get(sessionId) as { total: number };
      this.sessionCosts.set(sessionId, row.total);
    }
    return this.sessionCosts.get(sessionId)!;
  }

  /**
   * Check whether a session has exceeded its cost budget.
   *
   * @param sessionId - The session ID
   * @returns true if the session cost exceeds COST_LIMITS.perSessionUsd
   */
  isSessionBudgetExhausted(sessionId: string): boolean {
    const exhausted = this.getSessionCost(sessionId) >= COST_LIMITS.perSessionUsd;
    if (exhausted) slog.warn(`session budget exhausted session=${sessionId}`);
    return exhausted;
  }

  /**
   * Get the total cost for today (UTC calendar day).
   *
   * Queries the audits table for all costs recorded today.
   * Result is cached until invalidated by recordCost.
   *
   * @returns Total cost in USD for today
   */
  getDailyCost(): number {
    const today = utcDateString();

    if (this.dailyCostCache && this.dailyCostCache.date === today) {
      return this.dailyCostCache.total;
    }

    const row = this.db.prepare(
      `SELECT COALESCE(SUM(cost_usd), 0) AS total
       FROM audits
       WHERE date(started_at) = ?`
    ).get(today) as { total: number };

    const total = row.total;
    this.dailyCostCache = { date: today, total };
    return total;
  }

  /**
   * Check whether the daily cost budget is exhausted.
   *
   * @returns true if daily cost exceeds COST_LIMITS.dailyUsd
   */
  isDailyBudgetExhausted(): boolean {
    const exhausted = this.getDailyCost() >= COST_LIMITS.dailyUsd;
    if (exhausted) slog.warn(`daily budget exhausted total=$${this.getDailyCost().toFixed(2)}`);
    return exhausted;
  }

  /**
   * Get a full cost snapshot for status display.
   *
   * @param sessionId - Optional session ID (defaults to empty string)
   * @returns A CostSnapshot with all cost/budget information
   */
  getSnapshot(sessionId?: string): CostSnapshot {
    const sid = sessionId ?? '';
    const sessionCost = this.getSessionCost(sid);
    const dailyCost = this.getDailyCost();

    return {
      sessionCostUsd: sessionCost,
      dailyCostUsd: dailyCost,
      sessionBudgetRemainingUsd: Math.max(0, COST_LIMITS.perSessionUsd - sessionCost),
      dailyBudgetRemainingUsd: Math.max(0, COST_LIMITS.dailyUsd - dailyCost),
      perSessionCapUsd: COST_LIMITS.perSessionUsd,
      dailyCapUsd: COST_LIMITS.dailyUsd,
      sessionBudgetExhausted: sessionCost >= COST_LIMITS.perSessionUsd,
      dailyBudgetExhausted: dailyCost >= COST_LIMITS.dailyUsd,
    };
  }

  /**
   * Reset session cost tracking (e.g. when a session ends).
   *
   * @param sessionId - The session ID to reset
   */
  resetSession(sessionId: string): void {
    this.sessionCosts.delete(sessionId);
  }

  /**
   * Invalidate the daily cost cache, forcing a fresh DB query.
   */
  invalidateCache(): void {
    this.dailyCostCache = null;
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Get today's date as a UTC date string (YYYY-MM-DD).
 *
 * @returns UTC date string
 */
export function utcDateString(): string {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const day = String(now.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}
