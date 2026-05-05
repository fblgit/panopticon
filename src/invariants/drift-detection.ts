/**
 * Drift audit composition — prepares data for invariant_drift audits.
 *
 * These functions assemble the input data that gets interpolated into
 * the `invariant_drift` prompt template's `{{user_messages}}`,
 * `{{proposed_invariant}}`, `{{existing_invariants}}` variables.
 *
 * @module invariants/drift-detection
 */

import type { Database } from 'better-sqlite3';
import type { TurnRow, InvariantRow } from '../db/queries.js';
import { getTurns, getInvariants } from '../db/queries.js';

// ─── Types ───────────────────────────────────────────────────────────────────

/** A structured turn for formatting. */
export interface Turn {
  sequence_num: number;
  role: string;
  content: string | null;
  timestamp: string;
}

/** A structured invariant for formatting. */
export interface Invariant {
  id: string;
  content: string;
  source: string;
  priority: number;
  session_id: string | null;
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Compose the input data for an invariant_drift audit.
 *
 * Gathers user messages, existing active invariants, recent assistant turns,
 * and the proposed invariant — returning a record keyed to match the
 * `invariant_drift` prompt template's `{{variable}}` placeholders.
 *
 * @param db - Database connection
 * @param sessionId - Session to gather context from
 * @param proposedContent - The proposed invariant text
 * @param rationale - Optional rationale for the proposed invariant
 * @returns Record suitable for engine template interpolation
 */
export function composeDriftAuditInput(
  db: Database,
  sessionId: string,
  proposedContent: string,
  rationale?: string
): Record<string, unknown> {
  // All user-role turns — ground truth
  const allTurns = getTurns(db, sessionId);

  const userTurns = allTurns.filter(
    (t: TurnRow) => t.role === 'user' && t.content !== null
  );

  // Last 5 assistant turns for behavioral context
  const assistantTurns = allTurns
    .filter((t: TurnRow) => t.role === 'assistant' && t.content !== null)
    .slice(-5);

  // Active invariants (session-scoped + instance-level)
  const activeInvariants = getInvariants(db, sessionId, 'active');

  // Format for template interpolation
  const userMessages = formatUserMessages(
    userTurns.map((t: TurnRow) => ({
      sequence_num: t.sequence_num,
      role: t.role,
      content: t.content,
      timestamp: t.timestamp,
    }))
  );

  const existingInvariants = formatExistingInvariants(
    activeInvariants.map((inv: InvariantRow) => ({
      id: inv.id,
      content: inv.content,
      source: inv.source,
      priority: inv.priority,
      session_id: inv.session_id,
    }))
  );

  // Build the proposed invariant text with optional rationale
  const proposedText = rationale
    ? `Content: ${proposedContent}\nRationale: ${rationale}`
    : `Content: ${proposedContent}\nRationale: None provided`;

  // Recent model turns for behavioral context
  const recentModelTurns = assistantTurns
    .map(
      (t: TurnRow) =>
        `[Turn ${String(t.sequence_num)}] ${t.content ?? '[empty]'}`
    )
    .join('\n\n');

  return {
    proposed_invariant: proposedText,
    user_messages: userMessages,
    existing_invariants: existingInvariants,
    recent_model_turns: recentModelTurns || '[no assistant turns yet]',
  };
}

/**
 * Format user messages for the audit prompt.
 *
 * Produces a chronologically-ordered, numbered list of user messages
 * suitable for the `{{user_messages}}` template variable.
 *
 * @param turns - User-role turns to format
 * @returns Formatted string of user messages
 */
export function formatUserMessages(turns: Turn[]): string {
  if (turns.length === 0) {
    return '[no user messages in session]';
  }

  return turns
    .map(
      (t) =>
        `[Turn ${String(t.sequence_num)}] (${t.timestamp})\n${t.content ?? '[empty]'}`
    )
    .join('\n\n');
}

/**
 * Format existing invariants for the audit prompt.
 *
 * Produces a numbered list of active invariants with source and scope
 * information, suitable for the `{{existing_invariants}}` template variable.
 *
 * @param invariants - Active invariants to format
 * @returns Formatted string of existing invariants
 */
export function formatExistingInvariants(invariants: Invariant[]): string {
  if (invariants.length === 0) {
    return '[no active invariants]';
  }

  return invariants
    .map((inv, idx) => {
      const scope = inv.session_id ? 'session-scoped' : 'instance-level';
      return `${String(idx + 1)}. [${inv.source}] (${scope}, priority ${String(inv.priority)}) ${inv.content}`;
    })
    .join('\n');
}
