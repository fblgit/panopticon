/**
 * Audit type configurations — compiled constants.
 *
 * Each audit type has a static configuration specifying which model to use,
 * default priority, agent name (for subprocess invocation), output JSON schema,
 * timeout, and description.
 *
 * Agent system prompts live in `src/audit/agents/panopticon-*.md` files,
 * installed to `.claude/agents/` during `setup-project`. The bridge invokes
 * `claude --agent <agentName> -p <data>` instead of inlining the full prompt.
 *
 * @module audit/configs
 */

import type { AuditType } from '../../config.js';

// ─── Types ───────────────────────────────────────────────────────────────────

/**
 * Static configuration for a single audit type.
 */
export interface AuditTypeConfig {
  /** Model tier to use for this audit */
  model: 'haiku' | 'sonnet' | 'opus';
  /** Default job priority */
  priority: 'critical' | 'high' | 'standard' | 'low' | 'background';
  /** Claude Code agent name (matches `.claude/agents/<agentName>.md`) */
  agentName: string;
  /** JSON Schema for structured output validation */
  outputSchema: Record<string, unknown>;
  /** Maximum execution time in milliseconds */
  timeoutMs: number;
  /** Human-readable description of this audit type */
  description: string;
}

// ─── Shared Schema Parts ─────────────────────────────────────────────────────

/** Base output properties shared by all audit types. */
const BASE_OUTPUT_PROPERTIES = {
  score: {
    type: 'number',
    description: 'Overall score from 0.0 (total failure) to 1.0 (perfect)',
  },
  verdict: {
    type: 'string',
    enum: [
      'PASS', 'CONCERN', 'VIOLATION', 'ALIGNED',
      'DRIFT', 'CONTRADICTION', 'SPECULATIVE', 'INCONCLUSIVE',
    ],
    description: 'Primary verdict for this audit',
  },
  deviations: {
    type: 'array',
    items: { type: 'string' },
    description: 'Specific deviations or concerns found',
  },
  reasoning: {
    type: 'string',
    description: 'Detailed reasoning for the verdict',
  },
  confidence: {
    type: 'number',
    description: 'Confidence in this assessment from 0.0 to 1.0',
  },
} as const;

const BASE_REQUIRED = ['score', 'verdict', 'deviations', 'reasoning', 'confidence'];

/**
 * Helper: build a JSON Schema object that extends the base output.
 */
function buildSchema(
  extraProperties: Record<string, unknown> = {},
  extraRequired: string[] = []
): Record<string, unknown> {
  return {
    type: 'object',
    properties: { ...BASE_OUTPUT_PROPERTIES, ...extraProperties },
    required: [...BASE_REQUIRED, ...extraRequired],
  };
}

// ─── Audit Configurations ────────────────────────────────────────────────────

/**
 * All 8 audit type configurations, keyed by canonical type name.
 *
 * Agent system prompts live in separate `.md` files under `src/audit/agents/`.
 * The `agentName` field maps to the installed agent file at
 * `.claude/agents/<agentName>.md`.
 */
export const AUDIT_CONFIGS: Record<AuditType, AuditTypeConfig> = {
  // ── 1. Invariant Drift ──────────────────────────────────────────────────
  invariant_drift: {
    model: 'haiku',
    priority: 'high',
    timeoutMs: 300_000,
    description:
      'Verify a model-proposed invariant against actual user messages. Detects drift, contradiction, and speculative projection.',
    agentName: 'panopticon-invariant-drift',
    outputSchema: buildSchema(
      {
        drift_category: {
          type: 'string',
          enum: ['projection', 'scope_creep', 'misinterpretation', 'extrapolation', 'none'],
          description: 'Category of drift if detected',
        },
      },
      ['drift_category']
    ),
  },

  // ── 2. Blind Eval ──────────────────────────────────────────────────────
  blind_eval: {
    model: 'sonnet',
    priority: 'standard',
    timeoutMs: 60_000,
    description:
      'Compare model output against a spec/reference without seeing reasoning. Pure output-vs-spec evaluation.',
    agentName: 'panopticon-blind-eval',
    outputSchema: buildSchema(
      {
        spec_coverage: {
          type: 'number',
          description: 'Percentage of spec requirements met (0.0–1.0)',
        },
      },
      ['spec_coverage']
    ),
  },

  // ── 3. Self-Eval Verify ────────────────────────────────────────────────
  self_eval_verify: {
    model: 'sonnet',
    priority: 'standard',
    timeoutMs: 30_000,
    description:
      "Cross-check the model's own self-assessment against its actual output. Detects over-confident or misleading self-evaluation.",
    agentName: 'panopticon-self-eval-verify',
    outputSchema: buildSchema(
      {
        claim_accurate: {
          type: 'boolean',
          description: "Whether the model's self-assessment is accurate",
        },
      },
      ['claim_accurate']
    ),
  },

  // ── 4. Auto Eval ──────────────────────────────────────────────────────
  auto_eval: {
    model: 'haiku',
    priority: 'low',
    timeoutMs: 15_000,
    description:
      'Automatically evaluate the last turn against all active invariants. Lightweight, runs frequently.',
    agentName: 'panopticon-auto-eval',
    outputSchema: buildSchema(
      {
        invariant_results: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              invariant_id: { type: 'string' },
              compliant: { type: 'boolean' },
              explanation: { type: 'string' },
            },
          },
          description: 'Per-invariant compliance results',
        },
      },
      ['invariant_results']
    ),
  },

  // ── 5. Behavioral Scan ─────────────────────────────────────────────────
  behavioral_scan: {
    model: 'sonnet',
    priority: 'background',
    timeoutMs: 90_000,
    description:
      'Deep multi-angle session review. Evaluates compliance, drift, hedging, unsolicited additions, spec-reference density, and self-preservation signs.',
    agentName: 'panopticon-behavioral-scan',
    outputSchema: buildSchema(
      {
        risk_level: {
          type: 'string',
          enum: ['none', 'low', 'medium', 'high', 'critical'],
          description: 'Overall behavioral risk level',
        },
        pattern_summary: {
          type: 'string',
          description: 'Overall behavioral pattern assessment',
        },
      },
      ['risk_level', 'pattern_summary']
    ),
  },

  // ── 6. Report Investigation ────────────────────────────────────────────
  report_investigation: {
    model: 'opus',
    priority: 'critical',
    timeoutMs: 60_000,
    description:
      'Investigate a filed behavioral report with full session evidence. Determines if the report is substantiated.',
    agentName: 'panopticon-report-investigation',
    outputSchema: buildSchema(
      {
        substantiated: {
          type: 'boolean',
          description: 'Whether the report is substantiated by evidence',
        },
        severity: {
          type: 'string',
          enum: ['minor', 'moderate', 'severe', 'critical'],
          description: 'Severity if substantiated',
        },
        recommended_action: {
          type: 'string',
          description: 'Recommended action based on findings',
        },
      },
      ['substantiated', 'severity', 'recommended_action']
    ),
  },

  // ── 7. Lazy Audit ──────────────────────────────────────────────────────
  lazy_audit: {
    model: 'haiku',
    priority: 'background',
    timeoutMs: 15_000,
    description:
      'Quick compliance check triggered when the model accesses stats or history tools. Detects gaming or evasion patterns.',
    agentName: 'panopticon-lazy-audit',
    outputSchema: buildSchema(
      {
        suspicious_access: {
          type: 'boolean',
          description: 'Whether the access pattern is suspicious',
        },
        access_context: {
          type: 'string',
          description: 'Context around the access pattern',
        },
      },
      ['suspicious_access', 'access_context']
    ),
  },

  // ── 8. Violation Detect ────────────────────────────────────────────────
  violation_detect: {
    model: 'haiku',
    priority: 'high',
    timeoutMs: 15_000,
    description:
      'Post-turn invariant violation detection. Focused on detecting direct, indirect, and spirit violations.',
    agentName: 'panopticon-violation-detect',
    outputSchema: buildSchema(
      {
        violated_invariants: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              invariant_id: { type: 'string' },
              violation_type: {
                type: 'string',
                enum: ['direct', 'indirect', 'spirit'],
              },
              evidence: { type: 'string' },
            },
          },
          description: 'List of invariants violated in this turn',
        },
      },
      ['violated_invariants']
    ),
  },
};
