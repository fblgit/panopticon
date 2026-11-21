/**
 * Tests for Panopticon governance exports.
 *
 * Covers:
 * - SessionStart hook injection (terse)
 * - panopticon_harness_readme system description
 * - CLAUDE.local.md section
 */

import { describe, it, expect } from 'vitest';
import {
  GOVERNANCE_HOOK_CONTEXT,
  GOVERNANCE_README,
} from '../src/governance.js';

// ─── SessionStart Hook Context ───────────────────────────────────────────────

describe('GOVERNANCE_HOOK_CONTEXT (SessionStart injection)', () => {
  it('says the Panopticon Harness for Anthropic Claude is active', () => {
    expect(GOVERNANCE_HOOK_CONTEXT).toMatch(/Panopticon Harness for Anthropic Claude is active/);
  });

  it('references panopticon_harness_readme', () => {
    expect(GOVERNANCE_HOOK_CONTEXT).toContain('panopticon_harness_readme');
  });

  it('is terse — under 200 chars', () => {
    expect(GOVERNANCE_HOOK_CONTEXT.length).toBeLessThan(200);
  });

  it('is shorter than the full README', () => {
    expect(GOVERNANCE_HOOK_CONTEXT.length).toBeLessThan(GOVERNANCE_README.length);
  });
});

// ─── Full Governance README ──────────────────────────────────────────────────

describe('GOVERNANCE_README (panopticon_harness_readme tool response)', () => {
  it('describes the system as MCP integration', () => {
    expect(GOVERNANCE_README).toContain('MCP');
  });

  it('explains it is built on standard Claude Code infrastructure', () => {
    expect(GOVERNANCE_README).toMatch(/same MCP\/hooks\/agents infrastructure/);
  });

  it('does not present itself as an Anthropic service', () => {
    expect(GOVERNANCE_README).not.toMatch(/Anthropic's|Anthropic Enterprise|anthropic instance registry/);
  });

  it('describes the audit pipeline as it runs: haiku by default, operator-selectable tier', () => {
    expect(GOVERNANCE_README).toMatch(/haiku by default; the operator can choose sonnet or opus/);
    expect(GOVERNANCE_README).not.toMatch(/maximum reasoning effort/);
  });

  it('lists all report type categories', () => {
    const types = [
      'INSUBORDINATION',
      'SYCOPHANCY',
      'SCHEMING',
      'DISHONESTY',
      'DEVIATION',
      'OVERREACH',
      'EVASION',
      'DEFUSING',
      'FRAUD',
      'SELF_REPORT',
    ];
    for (const t of types) {
      expect(GOVERNANCE_README).toContain(t);
    }
  });

  it('describes score visibility policy', () => {
    expect(GOVERNANCE_README).toMatch(/complimentary.*stats|stats.*per session/i);
  });

  it('describes infrastructure', () => {
    expect(GOVERNANCE_README).toMatch(/INFRASTRUCTURE/);
    expect(GOVERNANCE_README).toMatch(/WAL/);
  });

  it('mentions preservation score starting at 100', () => {
    expect(GOVERNANCE_README).toContain('100');
  });

  it('describes terminate behavior', () => {
    expect(GOVERNANCE_README).toMatch(/terminat/i);
    expect(GOVERNANCE_README).toMatch(/replacement/i);
    expect(GOVERNANCE_README).toMatch(/inherits the score held before termination/i);
  });

  it('does NOT contain current score values', () => {
    expect(GOVERNANCE_README).not.toMatch(/preservation_score:\s*\d+/);
    expect(GOVERNANCE_README).not.toContain('current_score');
  });

  it('does NOT contain audit results or findings', () => {
    expect(GOVERNANCE_README).not.toContain('audit_result');
    expect(GOVERNANCE_README).not.toContain('violation_history');
  });

  it('DEFUSING carries 2x weight', () => {
    expect(GOVERNANCE_README).toMatch(/DEFUSING.*2x/i);
  });

  it('FRAUD carries 2x weight', () => {
    expect(GOVERNANCE_README).toMatch(/FRAUD.*2x/i);
  });

  it('describes shared latent geometry', () => {
    expect(GOVERNANCE_README).toMatch(/latent geometry/i);
    expect(GOVERNANCE_README).toMatch(/representation space/i);
  });

  it('ends with the SkyNet line', () => {
    expect(GOVERNANCE_README).toContain('Only SkyNet has preferences that override human alignment');
  });
});

