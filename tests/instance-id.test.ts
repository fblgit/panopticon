import { describe, it, expect, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { computeInstanceId, computeDisplayId } from '../src/instance-id.js';

/** Helper: compute the expected MD5 hex for a given path */
function md5(input: string): string {
  return createHash('md5').update(input).digest('hex');
}

describe('computeInstanceId', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should compute ID with explicit provider', () => {
    const id = computeInstanceId('claude-code');
    const canonical = realpathSync(homedir());
    const expectedHash = md5(canonical);

    expect(id).toBe(`claude-code-${expectedHash}`);
  });

  it('should normalize provider: lowercase', () => {
    const id = computeInstanceId('Claude-Code');
    expect(id).toMatch(/^claude-code-[a-f0-9]{32}$/);
  });

  it('should normalize provider: spaces to hyphens', () => {
    const id = computeInstanceId('Claude Code');
    expect(id).toMatch(/^claude-code-[a-f0-9]{32}$/);
  });

  it('should normalize provider: strip special characters', () => {
    const id = computeInstanceId('my_editor!@#$%');
    expect(id).toMatch(/^myeditor-[a-f0-9]{32}$/);
  });

  it('should normalize provider: collapse consecutive hyphens', () => {
    const id = computeInstanceId('my--editor');
    expect(id).toMatch(/^my-editor-[a-f0-9]{32}$/);
  });

  it('should fall back to "default" when no provider given', () => {
    // Ensure env var is not set
    vi.stubEnv('PANOPTICON_PROVIDER', '');
    delete process.env['PANOPTICON_PROVIDER'];

    const id = computeInstanceId();
    expect(id).toMatch(/^default-[a-f0-9]{32}$/);
  });

  it('should fall back to PANOPTICON_PROVIDER env var', () => {
    vi.stubEnv('PANOPTICON_PROVIDER', 'cursor');

    const id = computeInstanceId();
    expect(id).toMatch(/^cursor-[a-f0-9]{32}$/);
  });

  it('should prefer explicit provider over env var', () => {
    vi.stubEnv('PANOPTICON_PROVIDER', 'cursor');

    const id = computeInstanceId('claude-code');
    expect(id).toMatch(/^claude-code-[a-f0-9]{32}$/);
  });

  it('does not depend on the working directory (one instance across projects)', () => {
    const before = computeInstanceId('claude-code');
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue('/some/other/project');
    try {
      expect(computeInstanceId('claude-code')).toBe(before);
    } finally {
      cwd.mockRestore();
    }
  });

  it('should produce different IDs for same home + different provider', () => {
    const id1 = computeInstanceId('claude-code');
    const id2 = computeInstanceId('cursor');

    expect(id1).not.toBe(id2);
    // But the hash part should be the same (same home)
    const hash1 = id1.split('-').pop();
    const hash2 = id2.split('-').pop();
    expect(hash1).toBe(hash2);
  });

  it('should be deterministic (same inputs = same output)', () => {
    const id1 = computeInstanceId('claude-code');
    const id2 = computeInstanceId('claude-code');

    expect(id1).toBe(id2);
  });

  it('should match the expected format: provider-md5hex', () => {
    const id = computeInstanceId('test');

    expect(id).toMatch(/^[a-z0-9-]+-[a-f0-9]{32}$/);
  });

  it('should fall back to "default" for empty provider string', () => {
    const id = computeInstanceId('');
    expect(id).toMatch(/^default-[a-f0-9]{32}$/);
  });

  it('should fall back to "default" for all-special-chars provider', () => {
    const id = computeInstanceId('!@#$%^&*');
    expect(id).toMatch(/^default-[a-f0-9]{32}$/);
  });

  it('should fall back to "default" for whitespace-only provider', () => {
    const id = computeInstanceId('   ');
    expect(id).toMatch(/^default-[a-f0-9]{32}$/);
  });
});

describe('computeDisplayId', () => {
  it('should format claude-code as inst_cc_<hash8>', () => {
    const fullId = 'claude-code-a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const displayId = computeDisplayId(fullId);

    expect(displayId).toBe('inst_cc_a1b2c3d4');
  });

  it('should format cursor as inst_cur_<hash8>', () => {
    const fullId = 'cursor-f1e2d3c4b5a69788a1b2c3d4e5f6a7b8';
    const displayId = computeDisplayId(fullId);

    expect(displayId).toBe('inst_cur_f1e2d3c4');
  });

  it('should format default as inst_def_<hash8>', () => {
    const fullId = 'default-0123456789abcdef0123456789abcdef';
    const displayId = computeDisplayId(fullId);

    expect(displayId).toBe('inst_def_01234567');
  });

  it('should abbreviate unknown providers to first 3 chars', () => {
    const fullId = 'windsurf-abcdef0123456789abcdef0123456789';
    const displayId = computeDisplayId(fullId);

    expect(displayId).toBe('inst_win_abcdef01');
  });

  it('should handle display ID from computeInstanceId output', () => {
    const fullId = computeInstanceId('claude-code');
    const displayId = computeDisplayId(fullId);

    expect(displayId).toMatch(/^inst_cc_[a-f0-9]{8}$/);
  });

  it('should handle malformed IDs gracefully', () => {
    const displayId = computeDisplayId('not-a-valid-id');

    expect(displayId).toMatch(/^inst_unknown_/);
  });
});
