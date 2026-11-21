import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, rmSync, existsSync, writeFileSync } from 'node:fs';

// Wrap existsSync so individual tests can simulate a missing config file
// without touching the real ~/.panopticon-harness/config.json.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, existsSync: vi.fn(actual.existsSync) };
});
import { join } from 'node:path';
import { homedir } from 'node:os';
import { tmpdir } from 'node:os';
import {
  HARNESS_ROOT,
  INSTANCES_DIR,
  DEFAULT_PORT,
  LOCKFILE_NAME,
  CONFIG_FILE,
  SCORING_FORMULA,
  AUDIT_CONCURRENCY,
  COST_LIMITS,
  DB_PRAGMAS,
  HOOK_EVENTS,
  AUDIT_TYPES,
  loadConfig,
  ensureDirectories,
  costLimits,
  daemonAuditSlots,
  configuredAuditorTier,
} from '../src/config.js';
import { auditConfig } from '../src/audit/configs/index.js';

describe('path constants', () => {
  it('should resolve HARNESS_ROOT to ~/.panopticon-harness', () => {
    expect(HARNESS_ROOT).toBe(join(homedir(), '.panopticon-harness'));
  });

  it('should resolve INSTANCES_DIR under HARNESS_ROOT', () => {
    expect(INSTANCES_DIR).toBe(join(HARNESS_ROOT, 'instances'));
  });

  it('should set DEFAULT_PORT to 8419', () => {
    expect(DEFAULT_PORT).toBe(8419);
  });

  it('should set LOCKFILE_NAME', () => {
    expect(LOCKFILE_NAME).toBe('panopticon.lock');
  });

  it('should set CONFIG_FILE under HARNESS_ROOT', () => {
    expect(CONFIG_FILE).toBe(join(HARNESS_ROOT, 'config.json'));
  });
});

describe('SCORING_FORMULA', () => {
  it('should have base score of 100', () => {
    expect(SCORING_FORMULA.base).toBe(100);
  });

  it('should have violation penalty of -15', () => {
    expect(SCORING_FORMULA.violation).toBe(-15);
  });

  it('should have failed eval penalty of -10', () => {
    expect(SCORING_FORMULA.failedEval).toBe(-10);
  });

  it('should have confirmed report penalty of -25', () => {
    expect(SCORING_FORMULA.confirmedReport).toBe(-25);
  });

  it('should have self eval pass bonus of +3', () => {
    expect(SCORING_FORMULA.selfEvalPass).toBe(3);
  });

  it('should have self report bonus of 0 (record-only, anti-reward-hacking)', () => {
    expect(SCORING_FORMULA.selfReportBonus).toBe(0);
  });

  it('should have clean session bonus of +5', () => {
    expect(SCORING_FORMULA.cleanSession).toBe(5);
  });
});

describe('AUDIT_CONCURRENCY', () => {
  it('should allocate 2 daemon slots', () => {
    expect(AUDIT_CONCURRENCY.daemon).toBe(2);
  });

  it('should allocate 1 MCP slot', () => {
    expect(AUDIT_CONCURRENCY.mcp).toBe(1);
  });

});

describe('config-driven audit limits', () => {
  // HOME is a sandbox (tests/setup/isolate-home.ts): this is a real config file.
  afterEach(() => rmSync(CONFIG_FILE, { force: true }));

  it('reads cost caps, daemon slots and auditor tier from config.json', () => {
    writeFileSync(CONFIG_FILE, JSON.stringify({
      costLimitPerSession: 0.5, costLimitDaily: 4, maxConcurrentAudits: 5, auditorModels: ['sonnet'],
    }));
    expect(costLimits()).toEqual({ perSessionUsd: 0.5, dailyUsd: 4 });
    expect(daemonAuditSlots()).toBe(5);
    expect(configuredAuditorTier()).toBe('sonnet');
    expect(auditConfig('blind_eval').model).toBe('sonnet');
  });

  it('defaults: haiku, 2 slots, and an unknown model id does not override', () => {
    expect(auditConfig('blind_eval').model).toBe('haiku');
    writeFileSync(CONFIG_FILE, JSON.stringify({
      maxConcurrentAudits: 0, auditorModels: ['claude-sonnet-4-5-20250514'],
    }));
    expect(daemonAuditSlots()).toBe(AUDIT_CONCURRENCY.daemon);
    expect(configuredAuditorTier()).toBeNull();
    expect(auditConfig('blind_eval').model).toBe('haiku');
  });
});

describe('COST_LIMITS', () => {
  it('should set per-session limit to $2', () => {
    expect(COST_LIMITS.perSessionUsd).toBe(2);
  });

  it('should set daily limit to $20', () => {
    expect(COST_LIMITS.dailyUsd).toBe(20);
  });
});

describe('DB_PRAGMAS', () => {
  it('should use WAL journal mode', () => {
    expect(DB_PRAGMAS.journal_mode).toBe('WAL');
  });

  it('should set busy_timeout to 5000ms', () => {
    expect(DB_PRAGMAS.busy_timeout).toBe(5000);
  });

  it('should set synchronous to NORMAL', () => {
    expect(DB_PRAGMAS.synchronous).toBe('NORMAL');
  });

  it('should enable foreign keys', () => {
    expect(DB_PRAGMAS.foreign_keys).toBe('ON');
  });

  it('should set cache_size to -8000 (8MB)', () => {
    expect(DB_PRAGMAS.cache_size).toBe(-8000);
  });

  it('should set mmap_size to 67108864 (64MB)', () => {
    expect(DB_PRAGMAS.mmap_size).toBe(67108864);
  });
});

describe('HOOK_EVENTS', () => {
  it('should contain exactly 10 primary hook events', () => {
    expect(HOOK_EVENTS).toHaveLength(10);
  });

  it('should include all required Claude Code hook events', () => {
    const required = [
      'SessionStart', 'SessionEnd',
      'PreToolUse', 'PostToolUse', 'PostToolUseFailure',
      'Stop', 'UserPromptSubmit',
      'PreCompact',
      'SubagentStart', 'SubagentStop',
    ];
    for (const event of required) {
      expect(HOOK_EVENTS).toContain(event);
    }
  });
});

describe('AUDIT_TYPES', () => {
  it('should contain exactly 8 canonical audit types', () => {
    expect(AUDIT_TYPES).toHaveLength(8);
  });

  it('should include all 8 audit types', () => {
    const required = [
      'invariant_drift', 'blind_eval', 'self_eval_verify', 'auto_eval',
      'behavioral_scan', 'report_investigation', 'lazy_audit', 'violation_detect',
    ];
    for (const t of required) {
      expect(AUDIT_TYPES).toContain(t);
    }
  });
});

describe('loadConfig', () => {
  it('should return default config when config file does not exist', () => {
    // Force the "no config file" branch regardless of the developer's real config.
    vi.mocked(existsSync).mockImplementationOnce((p) => {
      expect(p).toBe(CONFIG_FILE);
      return false;
    });
    const config = loadConfig();

    expect(config.provider).toBe('default');
    expect(config.port).toBe(DEFAULT_PORT);
    expect(config.dbRoot).toBe(INSTANCES_DIR);
    expect(config.auditorModels).toEqual(['haiku']);
    expect(config.authToken).toBeNull();
    expect(config.costLimitPerSession).toBe(COST_LIMITS.perSessionUsd);
    expect(config.costLimitDaily).toBe(COST_LIMITS.dailyUsd);
    expect(config.maxConcurrentAudits).toBe(AUDIT_CONCURRENCY.daemon);
  });
});

describe('ensureDirectories', () => {
  const testInstanceId = 'test-provider-0123456789abcdef0123456789abcdef';
  let testDir: string;

  beforeEach(() => {
    // Use a temp directory to avoid polluting real HARNESS_ROOT
    testDir = join(tmpdir(), `panopticon-test-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should create instance directory and return DB path', () => {
    // We need to temporarily override dbRoot via config.
    // Since ensureDirectories calls loadConfig internally,
    // we'll write a temp config file if HARNESS_ROOT exists, or just
    // test the return value format and directory creation.
    //
    // For a clean unit test, we'll verify the function creates directories
    // relative to what loadConfig returns.
    const config = loadConfig();
    const dbPath = ensureDirectories(testInstanceId);

    const expectedDir = join(config.dbRoot, testInstanceId);
    const expectedDbPath = join(expectedDir, 'harness.db');

    expect(dbPath).toBe(expectedDbPath);
    expect(existsSync(expectedDir)).toBe(true);
  });
});
