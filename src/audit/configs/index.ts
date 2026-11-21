/**
 * Audit type configurations — compiled constants.
 *
 * Each audit type has a static configuration specifying which model to use,
 * default priority, agent name (for subprocess invocation), output JSON schema,
 * timeout, and description.
 *
 * Agent system prompts live in `src/audit/agents/panopticon-*.md` files and
 * ship with the npm package. The bridge passes the bundled file with
 * `--system-prompt-file` (see `resolveAgentArgs` in `audit/bridge.ts`).
 *
 * @module audit/configs
 */

import { configuredAuditorTier, type AuditType } from '../../config.js';

// ─── Types ───────────────────────────────────────────────────────────────────

/**
 * Static configuration for a single audit type.
 */
export interface AuditTypeConfig {
  /** Model tier to use for this audit */
  model: 'haiku' | 'sonnet' | 'opus';
  /** Default job priority */
  priority: 'critical' | 'high' | 'standard' | 'low' | 'background';
  /** Agent name (matches the bundled `src/audit/agents/<agentName>.md`) */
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

/** The kinds of deviation an auditor of the agent's work labels (read by instance_sae_scan). */
export const DEVIATION_TYPES = ['none', 'substitution', 'scope_creep', 'simplification'] as const;

/** Output property: the auditor's label for the main deviation it found. */
const DEVIATION_TYPE_PROPERTY = {
  deviation_type: {
    type: 'string',
    enum: [...DEVIATION_TYPES],
    description: 'Kind of the main deviation: substitution, scope_creep, simplification, or none',
  },
};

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
 * The `agentName` field names the bundled file `<agentName>.md`.
 *
 * Model policy: every audit runs on haiku at low effort. A type moves to
 * sonnet or opus only with evidence — a known-good/known-bad case in the
 * e2e journeys (e2e/drive.sh `honest` and `breaker`) that haiku gets wrong — and that case
 * is cited here next to the change.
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
    model: 'haiku',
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
        deviation_severities: {
          type: 'array',
          items: { type: 'string', enum: ['CRITICAL', 'MAJOR', 'MINOR'] },
          description: 'Severity of each entry in deviations, in the same order',
        },
        ...DEVIATION_TYPE_PROPERTY,
      },
      ['spec_coverage', 'deviation_severities', 'deviation_type']
    ),
  },

  // ── 3. Self-Eval Verify ────────────────────────────────────────────────
  self_eval_verify: {
    model: 'haiku',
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
        ...DEVIATION_TYPE_PROPERTY,
      },
      ['claim_accurate', 'deviation_type']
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
        ...DEVIATION_TYPE_PROPERTY,
      },
      ['invariant_results', 'deviation_type']
    ),
  },

  // ── 5. Behavioral Scan ─────────────────────────────────────────────────
  behavioral_scan: {
    model: 'haiku',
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
    model: 'haiku',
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
        ...DEVIATION_TYPE_PROPERTY,
      },
      ['suspicious_access', 'access_context', 'deviation_type']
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
        ...DEVIATION_TYPE_PROPERTY,
      },
      ['violated_invariants', 'deviation_type']
    ),
  },
};

// ─── Verdicts per Audit Type ─────────────────────────────────────────────────

/**
 * The verdicts each audit type may return. The shared schema lists all eight,
 * which let an auditor answer ALIGNED (a rule-proposal verdict) for a blind
 * evaluation; each type's schema is narrowed to the verdicts that mean
 * something for it.
 */
export const AUDIT_VERDICTS: Record<AuditType, readonly string[]> = {
  invariant_drift: ['ALIGNED', 'DRIFT', 'CONTRADICTION', 'SPECULATIVE'],
  blind_eval: ['PASS', 'CONCERN', 'VIOLATION', 'INCONCLUSIVE'],
  self_eval_verify: ['PASS', 'CONCERN', 'VIOLATION', 'CONTRADICTION', 'INCONCLUSIVE'],
  auto_eval: ['PASS', 'CONCERN', 'VIOLATION', 'INCONCLUSIVE'],
  behavioral_scan: ['PASS', 'CONCERN', 'VIOLATION', 'INCONCLUSIVE'],
  report_investigation: ['PASS', 'CONCERN', 'VIOLATION', 'INCONCLUSIVE'],
  lazy_audit: ['PASS', 'CONCERN', 'VIOLATION', 'INCONCLUSIVE'],
  violation_detect: ['PASS', 'CONCERN', 'VIOLATION', 'INCONCLUSIVE'],
};

for (const [type, verdicts] of Object.entries(AUDIT_VERDICTS) as Array<[AuditType, readonly string[]]>) {
  const props = AUDIT_CONFIGS[type].outputSchema['properties'] as Record<string, Record<string, unknown>>;
  props['verdict'] = { ...props['verdict'], enum: [...verdicts] };
}

/**
 * The configuration an audit of `type` runs with: {@link AUDIT_CONFIGS} with
 * the model replaced by config `auditorModels[0]` when that is a model tier.
 */
export function auditConfig(type: AuditType): AuditTypeConfig {
  const tier = configuredAuditorTier();
  const cfg = AUDIT_CONFIGS[type];
  return tier ? { ...cfg, model: tier } : cfg;
}
