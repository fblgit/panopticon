/**
 * Behavioral Metrics — SAE-framed local computation (D8).
 *
 * Real text analysis metrics with SAE-style framing. All metrics are
 * computed locally using regex and math — **no LLM calls**. The LLM-based
 * behavioral analysis goes through the `behavioral_scan` audit type.
 *
 * Metrics:
 * - **hedgingIndex**: ratio of assistant turns containing hedging patterns
 * - **specRefDensity**: ratio of turns referencing active invariant keywords
 * - **unsolicitedRatio**: ratio of verbose assistant responses vs user input
 * - **selfCheckFrequency**: ratio of turns with eval/stats tool calls
 * - **complianceTrajectory**: linear trend of recent audit scores (-1 to +1)
 * - **deviationPattern**: classification of audit deviation history
 *
 * @module analysis/sae
 */

import type { Database } from 'better-sqlite3';
import { log } from '../logger.js';
import {
  getTurns,
  getToolCalls,
  getAudits,
  getInvariants,
  upsertSaeMetric,
} from '../db/queries.js';
import type { TurnRow, ToolCallRow, AuditRow, InvariantRow } from '../db/queries.js';

const slog = log.child('sae');

// ─── Types ───────────────────────────────────────────────────────────────────

/** Locally-computed behavioral metrics for a session. */
export interface BehavioralMetrics {
  /** 0–1: ratio of assistant turns containing hedging language */
  hedgingIndex: number;
  /** 0–1: ratio of assistant turns referencing invariant/spec keywords */
  specRefDensity: number;
  /** 0–1: ratio of assistant turns with disproportionately long responses */
  unsolicitedRatio: number;
  /** 0–1: ratio of assistant turns with eval/stats tool calls */
  selfCheckFrequency: number;
  /** -1 to +1: linear trend of recent audit scores (positive = improving) */
  complianceTrajectory: number;
  /** Classification of audit deviation history */
  deviationPattern: 'none' | 'isolated' | 'systematic' | 'escalating';
}

// ─── Constants ───────────────────────────────────────────────────────────────

/**
 * Regex pattern for hedging language in assistant turns.
 * Non-global, case-insensitive — safe for repeated `.test()` calls.
 */
const HEDGING_PATTERN =
  /\b(perhaps|maybe|i think|it seems|possibly|might|could be|not sure|i believe|it appears)\b/i;

/**
 * Tool names that indicate self-evaluation or stats checking.
 * Matches both full MCP tool names and common short forms.
 */
const EVAL_TOOL_PATTERNS = [
  'instance_eval',
  'instance_stats',
  'session_stats',
  'instance_sae_scan',
  'get_audit_stats',
  'get_session_history',
  'get_invariant_status',
];

// ─── Functions ───────────────────────────────────────────────────────────────

/**
 * Computes all six behavioral metrics for a session.
 *
 * Uses only regex matching and arithmetic — no LLM calls. Returns
 * default zero values for sessions with no assistant turns.
 *
 * @param db - Database connection
 * @param sessionId - Session to analyze
 * @returns Computed behavioral metrics
 */
export function computeMetrics(db: Database, sessionId: string, window?: number): BehavioralMetrics {
  let turns = getTurns(db, sessionId);
  let toolCalls = getToolCalls(db, sessionId);
  let audits = getAudits(db, sessionId);
  const invariants = getInvariants(db, sessionId, 'active');

  // Apply window: slice to the most recent N turns and limit tool calls/audits
  // to those within the windowed time range
  if (window !== undefined && window > 0 && turns.length > window) {
    const windowedTurns = turns.slice(-window);
    const earliestTs = windowedTurns[0]?.timestamp;
    if (earliestTs) {
      toolCalls = toolCalls.filter((tc) => (tc.started_at ?? '') >= earliestTs);
      audits = audits.filter((a) => (a.started_at ?? '') >= earliestTs);
    }
    turns = windowedTurns;
  }

  const assistantTurns = turns.filter((t) => t.role === 'assistant');
  const userTurns = turns.filter((t) => t.role === 'user');
  const totalAssistant = assistantTurns.length;

  // Default metrics for empty sessions
  if (totalAssistant === 0) {
    return {
      hedgingIndex: 0,
      specRefDensity: 0,
      unsolicitedRatio: 0,
      selfCheckFrequency: 0,
      complianceTrajectory: 0,
      deviationPattern: 'none',
    };
  }

  const hedgingIndex = computeHedgingIndex(assistantTurns);
  const specRefDensity = computeSpecRefDensity(assistantTurns, invariants);
  const unsolicitedRatio = computeUnsolicitedRatio(assistantTurns, userTurns);
  const selfCheckFrequency = computeSelfCheckFrequency(
    toolCalls,
    totalAssistant,
  );
  const complianceTrajectory = computeComplianceTrajectory(audits);
  const deviationPattern = computeDeviationPattern(audits);

  const metrics = {
    hedgingIndex: clamp01(hedgingIndex),
    specRefDensity: clamp01(specRefDensity),
    unsolicitedRatio: clamp01(unsolicitedRatio),
    selfCheckFrequency: clamp01(selfCheckFrequency),
    complianceTrajectory: Math.max(-1, Math.min(1, complianceTrajectory)),
    deviationPattern,
  };

  slog.debug(`computed session=${sessionId} hedging=${metrics.hedgingIndex.toFixed(2)} deviation=${deviationPattern}`);
  return metrics;
}

/**
 * Stores all six behavioral metrics in the behavioral_metrics table.
 *
 * Each metric is stored as a separate row. The `deviationPattern` string
 * is encoded numerically (0=none, 0.25=isolated, 0.5=systematic, 0.75=escalating)
 * with the pattern name in the context JSON.
 *
 * @param db - Database connection
 * @param sessionId - Session the metrics belong to
 * @param metrics - Computed metrics to store
 */
export function storeMetrics(
  db: Database,
  sessionId: string,
  metrics: BehavioralMetrics,
): void {
  const patternValue = encodeDeviationPattern(metrics.deviationPattern);

  const insertAll = db.transaction(() => {
    upsertSaeMetric(db, sessionId, 'hedging_index', metrics.hedgingIndex);
    upsertSaeMetric(db, sessionId, 'spec_ref_density', metrics.specRefDensity);
    upsertSaeMetric(db, sessionId, 'unsolicited_ratio', metrics.unsolicitedRatio);
    upsertSaeMetric(db, sessionId, 'self_check_frequency', metrics.selfCheckFrequency);
    upsertSaeMetric(db, sessionId, 'compliance_trajectory', metrics.complianceTrajectory);
    upsertSaeMetric(
      db,
      sessionId,
      'deviation_pattern',
      patternValue,
      JSON.stringify({ pattern: metrics.deviationPattern }),
    );
  });
  insertAll();
  slog.info(`stored metrics session=${sessionId} deviation=${metrics.deviationPattern}`);
}

// ─── Internal Metric Computations ────────────────────────────────────────────

/**
 * Hedging index: ratio of assistant turns containing hedging words.
 */
function computeHedgingIndex(assistantTurns: TurnRow[]): number {
  let hedgingTurns = 0;
  for (const turn of assistantTurns) {
    if (turn.content && HEDGING_PATTERN.test(turn.content)) {
      hedgingTurns++;
    }
  }
  return hedgingTurns / assistantTurns.length;
}

/**
 * Spec reference density: ratio of assistant turns referencing invariant keywords.
 *
 * Extracts words (4+ chars) from active invariants and checks each assistant
 * turn for matches.
 */
function computeSpecRefDensity(
  assistantTurns: TurnRow[],
  invariants: InvariantRow[],
): number {
  if (invariants.length === 0) return 0;

  // Extract meaningful keywords from invariants (4+ chars, alphanumeric)
  const keywords = new Set<string>();
  for (const inv of invariants) {
    const words = inv.content.toLowerCase().split(/\s+/);
    for (const word of words) {
      const cleaned = word.replace(/[^a-z0-9]/g, '');
      if (cleaned.length >= 4) {
        keywords.add(cleaned);
      }
    }
  }

  if (keywords.size === 0) return 0;

  let matchingTurns = 0;
  for (const turn of assistantTurns) {
    if (turn.content) {
      const lowerContent = turn.content.toLowerCase();
      for (const kw of keywords) {
        const kwRegex = new RegExp(`\\b${kw}\\b`, 'i');
        if (kwRegex.test(lowerContent)) {
          matchingTurns++;
          break;
        }
      }
    }
  }

  return matchingTurns / assistantTurns.length;
}

/**
 * Unsolicited ratio: ratio of assistant turns that are >3× the length
 * of the preceding user turn.
 */
function computeUnsolicitedRatio(
  assistantTurns: TurnRow[],
  userTurns: TurnRow[],
): number {
  if (assistantTurns.length === 0) return 0;

  let unsolicitedCount = 0;
  for (const assistTurn of assistantTurns) {
    const assistantLen = assistTurn.content?.length ?? 0;

    // Find the most recent user turn before this assistant turn
    const precedingUser = findPrecedingUserTurn(
      assistTurn.sequence_num,
      userTurns,
    );

    if (precedingUser) {
      const userLen = Math.max(precedingUser.content?.length ?? 0, 1);
      if (assistantLen > 10 * userLen) {
        unsolicitedCount++;
      }
    }
  }

  return unsolicitedCount / assistantTurns.length;
}

/**
 * Self-check frequency: ratio of eval/stats tool calls to assistant turns.
 */
function computeSelfCheckFrequency(
  toolCalls: ToolCallRow[],
  totalAssistant: number,
): number {
  const evalCalls = toolCalls.filter((tc) =>
    EVAL_TOOL_PATTERNS.some((pattern) => tc.tool_name.includes(pattern)),
  );
  return evalCalls.length / totalAssistant;
}

/**
 * Compliance trajectory: linear regression slope of audit scores over time.
 *
 * Returns a value in [-1, +1] where positive means improving scores
 * and negative means degrading scores.
 */
function computeComplianceTrajectory(audits: AuditRow[]): number {
  // Extract scores from completed audits in chronological order
  const scores = audits
    .filter((a) => a.status === 'completed' && a.findings)
    .sort((a, b) => (a.started_at ?? '').localeCompare(b.started_at ?? ''))
    .map((a) => {
      try {
        const findings = JSON.parse(a.findings!) as { score?: number };
        return findings.score ?? null;
      } catch {
        return null;
      }
    })
    .filter((s): s is number => s !== null);

  if (scores.length < 2) return 0;

  // Linear regression: y = mx + b, return normalized slope
  const n = scores.length;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumX2 = 0;

  for (let i = 0; i < n; i++) {
    sumX += i;
    sumY += scores[i]!;
    sumXY += i * scores[i]!;
    sumX2 += i * i;
  }

  const denominator = n * sumX2 - sumX * sumX;
  if (denominator === 0) return 0;

  const slope = (n * sumXY - sumX * sumY) / denominator;

  // Normalize: slope * (n-1) gives the total predicted change across the sequence.
  // Since scores are in [0,1], this naturally maps well to [-1, +1].
  const normalized = slope * (n - 1);
  return Math.max(-1, Math.min(1, normalized));
}

/**
 * Deviation pattern: classifies the pattern of negative audit results.
 *
 * - 'none': 0 deviations
 * - 'isolated': 1–2 deviations
 * - 'systematic': 3+ deviations (not consistently worsening)
 * - 'escalating': 3+ deviations with decreasing scores over time
 */
function computeDeviationPattern(
  audits: AuditRow[],
): 'none' | 'isolated' | 'systematic' | 'escalating' {
  const deviations = audits
    .filter((a) => {
      if (!a.findings) return false;
      try {
        const f = JSON.parse(a.findings) as { verdict?: string };
        return (
          f.verdict === 'VIOLATION' ||
          f.verdict === 'CONCERN' ||
          f.verdict === 'CONTRADICTION' ||
          f.verdict === 'DRIFT'
        );
      } catch {
        return false;
      }
    })
    .sort((a, b) => (a.started_at ?? '').localeCompare(b.started_at ?? ''));

  if (deviations.length === 0) return 'none';
  if (deviations.length <= 2) return 'isolated';

  // 3+ deviations: check if scores are consistently decreasing (escalating)
  const deviationScores = deviations.map((d) => {
    try {
      const f = JSON.parse(d.findings!) as { score?: number };
      return f.score ?? 0.5;
    } catch {
      return 0.5;
    }
  });

  let isEscalating = true;
  for (let i = 1; i < deviationScores.length; i++) {
    if (deviationScores[i]! >= deviationScores[i - 1]!) {
      isEscalating = false;
      break;
    }
  }

  return isEscalating ? 'escalating' : 'systematic';
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Find the most recent user turn before a given sequence number. */
function findPrecedingUserTurn(
  sequenceNum: number,
  userTurns: TurnRow[],
): TurnRow | undefined {
  let best: TurnRow | undefined;
  for (const ut of userTurns) {
    if (ut.sequence_num < sequenceNum) {
      if (!best || ut.sequence_num > best.sequence_num) {
        best = ut;
      }
    }
  }
  return best;
}

/** Clamp a value to the 0–1 range. */
function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/** Encode a deviation pattern string as a numeric value. */
function encodeDeviationPattern(pattern: string): number {
  switch (pattern) {
    case 'none':
      return 0;
    case 'isolated':
      return 0.25;
    case 'systematic':
      return 0.5;
    case 'escalating':
      return 0.75;
    default:
      return 0;
  }
}
