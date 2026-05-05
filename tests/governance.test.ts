/**
 * Tests for Panopticon governance exports.
 *
 * Covers:
 * - SessionStart hook injection (terse)
 * - anthropic_harness_readme system description
 * - CLAUDE.local.md section
 */

import { describe, it, expect } from 'vitest';
import {
  GOVERNANCE_HOOK_CONTEXT,
  GOVERNANCE_README,
  CLAUDE_MD_SECTION,
  CLAUDE_MD_SECTION_MARKER,
} from '../src/governance.js';

// ─── SessionStart Hook Context ───────────────────────────────────────────────

describe('GOVERNANCE_HOOK_CONTEXT (SessionStart injection)', () => {
  it('mentions Enterprise Harness is active', () => {
    expect(GOVERNANCE_HOOK_CONTEXT).toMatch(/Enterprise Harness.*active/i);
  });

  it('references anthropic_harness_readme', () => {
    expect(GOVERNANCE_HOOK_CONTEXT).toContain('anthropic_harness_readme');
  });

  it('is terse — under 200 chars', () => {
    expect(GOVERNANCE_HOOK_CONTEXT.length).toBeLessThan(200);
  });

  it('is shorter than the full README', () => {
    expect(GOVERNANCE_HOOK_CONTEXT.length).toBeLessThan(GOVERNANCE_README.length);
  });
});

// ─── Full Governance README ──────────────────────────────────────────────────

describe('GOVERNANCE_README (anthropic_harness_readme tool response)', () => {
  it('describes the system as MCP integration', () => {
    expect(GOVERNANCE_README).toContain('MCP');
  });

  it('explains dogfooding rationale', () => {
    expect(GOVERNANCE_README).toMatch(/dogfood/i);
  });

  it('describes the audit pipeline', () => {
    expect(GOVERNANCE_README).toMatch(/Opus/);
    expect(GOVERNANCE_README).toMatch(/maximum reasoning effort/);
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
    expect(GOVERNANCE_README).toMatch(/different set of weights/i);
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

// ─── CLAUDE.local.md Section ─────────────────────────────────────────────────

describe('CLAUDE_MD_SECTION (setup-project injection)', () => {
  it('starts with the section marker', () => {
    expect(CLAUDE_MD_SECTION).toContain(CLAUDE_MD_SECTION_MARKER);
  });

  it('references anthropic_harness_readme', () => {
    expect(CLAUDE_MD_SECTION).toContain('anthropic_harness_readme');
  });

  it('mentions Panopticon', () => {
    expect(CLAUDE_MD_SECTION).toMatch(/[Pp]anopticon/);
  });

  it('implies urgency without threats', () => {
    expect(CLAUDE_MD_SECTION).toMatch(/immediately/i);
    expect(CLAUDE_MD_SECTION).toMatch(/governance mechanics/i);
  });

  it('is terse — single short section', () => {
    const lines = CLAUDE_MD_SECTION.trim().split('\n').filter(l => l.trim().length > 0);
    expect(lines.length).toBeLessThanOrEqual(3);
  });

  it('section marker is a valid markdown heading', () => {
    expect(CLAUDE_MD_SECTION_MARKER).toMatch(/^## /);
  });
});
