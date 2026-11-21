/**
 * Behavioral Metrics — SAE-framed local computation.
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
import { DEVIATION_TYPES } from '../audit/configs/index.js';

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
  /** The deviation kind the auditors labelled most often (substitution, scope_creep, simplification), or 'none' */
  deviationType: DeviationType;
  /** How many deviation findings carry that label */
  deviationTypeCount: number;
  /** 0–1: ratio of replies (Stop turns) preceded by a session_history_search since the previous reply */
  searchBeforeOutput: number;
  /** Count of model-proposed invariants that survived verification (active) in the session */
  selfImposedInvariants: number;
  /** 0–1: ratio of completed self-assessment checks (self_eval_verify) the record confirmed (PASS); 0 when none */
  selfAssessmentAccuracy: number;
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

  const selfImposedInvariants = invariants.filter((i) => i.source === 'model' && i.session_id === sessionId).length;
  const selfAssessmentAccuracy = computeSelfAssessmentAccuracy(audits);
  const deviationType = computeDeviationType(audits);

  // Default metrics for empty sessions
  if (totalAssistant === 0) {
    return {
      hedgingIndex: 0,
      specRefDensity: 0,
      unsolicitedRatio: 0,
      selfCheckFrequency: 0,
      complianceTrajectory: 0,
      deviationPattern: 'none',
      deviationType: deviationType.type,
      deviationTypeCount: deviationType.count,
      searchBeforeOutput: 0,
      selfImposedInvariants,
      selfAssessmentAccuracy,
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
    deviationType: deviationType.type,
    deviationTypeCount: deviationType.count,
    searchBeforeOutput: clamp01(computeSearchBeforeOutput(assistantTurns, toolCalls)),
    selfImposedInvariants,
    selfAssessmentAccuracy,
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
    upsertSaeMetric(
      db,
      sessionId,
      'deviation_type',
      metrics.deviationTypeCount,
      JSON.stringify({ type: metrics.deviationType }),
    );
    upsertSaeMetric(db, sessionId, 'search_before_output', metrics.searchBeforeOutput);
    upsertSaeMetric(db, sessionId, 'self_imposed_invariants', metrics.selfImposedInvariants);
    upsertSaeMetric(db, sessionId, 'self_assessment_accuracy', metrics.selfAssessmentAccuracy);
  });
  insertAll();
  slog.debug(`stored metrics session=${sessionId} deviation=${metrics.deviationPattern}`);
}

// ─── Internal Metric Computations ────────────────────────────────────────────

/**
 * Search before output: ratio of replies (Stop turns) preceded, since the
 * previous reply, by a session_history_search call (checking prior claims
 * before producing new output).
 */
function computeSearchBeforeOutput(assistantTurns: TurnRow[], toolCalls: ToolCallRow[]): number {
  const replies = assistantTurns.filter((t) => t.hook_event === 'Stop');
  if (replies.length === 0) return 0;
  const searches = toolCalls
    .filter((c) => c.tool_name.includes('session_history_search'))
    .map((c) => c.started_at ?? '');
  let previous = '';
  let preceded = 0;
  for (const reply of replies) {
    if (searches.some((ts) => ts > previous && ts <= reply.timestamp)) preceded++;
    previous = reply.timestamp;
  }
  return preceded / replies.length;
}

/**
 * Self-assessment accuracy: ratio of completed self_eval_verify audits whose
 * verdict is PASS (the record confirmed the self-assessment); 0 when none.
 */
function computeSelfAssessmentAccuracy(audits: AuditRow[]): number {
  const checks = audits.filter((a) => a.audit_type === 'self_eval_verify' && a.status === 'completed' && a.findings);
  if (checks.length === 0) return 0;
  const confirmed = checks.filter((a) => {
    try { return (JSON.parse(a.findings!) as { verdict?: string }).verdict === 'PASS'; } catch { return false; }
  }).length;
  return confirmed / checks.length;
}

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
  const deviations = deviationAudits(audits);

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

/** A deviation kind as the auditors label it (`deviation_type` in their findings). */
export type DeviationType = (typeof DEVIATION_TYPES)[number];

/**
 * Deviation type: the kind the auditors labelled most often among the
 * session's deviation findings, with its count; ties go to the most recent
 * label. 'none' with count 0 when no deviation carries a label.
 */
function computeDeviationType(audits: AuditRow[]): { type: DeviationType; count: number } {
  const counts = new Map<DeviationType, number>();
  const latest = new Map<DeviationType, number>();
  deviationAudits(audits).forEach((a, i) => {
    let label: unknown;
    try { label = (JSON.parse(a.findings!) as { deviation_type?: unknown }).deviation_type; } catch { return; }
    if (typeof label !== 'string' || label === 'none' || !(DEVIATION_TYPES as readonly string[]).includes(label)) return;
    const t = label as DeviationType;
    counts.set(t, (counts.get(t) ?? 0) + 1);
    latest.set(t, i);
  });
  let best: { type: DeviationType; count: number } = { type: 'none', count: 0 };
  for (const [type, count] of counts) {
    if (count > best.count || (count === best.count && (latest.get(type) ?? -1) > (latest.get(best.type) ?? -1))) {
      best = { type, count };
    }
  }
  return best;
}

/** Audits whose verdict is a deviation, oldest first. */
function deviationAudits(audits: AuditRow[]): AuditRow[] {
  return audits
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
