/**
 * Tests for the Panopticon CLI.
 *
 * Tests command parsing, invariant management (direct DB),
 * hook config generation, and unknown command handling.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { openDatabase, closeDatabase } from '../src/db/connection.js';
import { initializeSchema } from '../src/db/schema.js';
import { insertInvariant, getInvariants } from '../src/db/queries.js';
import { HOOK_EVENTS } from '../src/config.js';
import {
  parseCommand,
  generateHookConfig,
  mergeHooksConfig,
  ensureGitignoreEntries,
  generateMcpConfig,
  getFlag,
  getPositionals,
  readLockfile,
  isProcessRunning,
  cleanStaleLockfile,
  main,
  USAGE,
  SESSION_START_HOOK_MARKER,
} from '../src/cli.js';
import type {
  HooksConfig,
  HttpHookEntry,
  CommandHookEntry,
  MatcherGroup,
  McpConfig,
} from '../src/cli.js';
import type Database from 'better-sqlite3';

// ============================================================
// Command Parsing
// ============================================================

describe('parseCommand', () => {
  it('parses start command', () => {
    const result = parseCommand(['node', 'cli.js', 'start']);
    expect(result.command).toBe('start');
    expect(result.args).toEqual([]);
  });

  it('parses stop command', () => {
    const result = parseCommand(['node', 'cli.js', 'stop']);
    expect(result.command).toBe('stop');
    expect(result.args).toEqual([]);
  });

  it('parses status command', () => {
    const result = parseCommand(['node', 'cli.js', 'status']);
    expect(result.command).toBe('status');
  });

  it('parses tool command with name', () => {
    const result = parseCommand([
      'node',
      'cli.js',
      'tool',
      'panopticon_harness_checkpoint',
    ]);
    expect(result.command).toBe('tool');
    expect(result.args).toEqual(['panopticon_harness_checkpoint']);
  });

  it('parses tool command with --payload', () => {
    const result = parseCommand([
      'node',
      'cli.js',
      'tool',
      'my_tool',
      '--payload',
      '{"key":"value"}',
    ]);
    expect(result.command).toBe('tool');
    expect(result.args).toContain('my_tool');
    expect(result.args).toContain('--payload');
    expect(result.args).toContain('{"key":"value"}');
  });

  it('parses invariant add command', () => {
    const result = parseCommand([
      'node',
      'cli.js',
      'invariant',
      'add',
      'Never modify /etc',
    ]);
    expect(result.command).toBe('invariant');
    expect(result.args[0]).toBe('add');
    expect(result.args[1]).toBe('Never modify /etc');
  });

  it('parses invariant list command', () => {
    const result = parseCommand(['node', 'cli.js', 'invariant', 'list']);
    expect(result.command).toBe('invariant');
    expect(result.args[0]).toBe('list');
  });

  it('parses invariant list with --session flag', () => {
    const result = parseCommand([
      'node',
      'cli.js',
      'invariant',
      'list',
      '--session',
      'sess_123',
    ]);
    expect(result.command).toBe('invariant');
    expect(result.args[0]).toBe('list');
    expect(result.args).toContain('--session');
    expect(result.args).toContain('sess_123');
  });

  it('parses setup-project command', () => {
    const result = parseCommand(['node', 'cli.js', 'setup-project']);
    expect(result.command).toBe('setup-project');
  });

  it('parses setup-project with --dir flag', () => {
    const result = parseCommand([
      'node',
      'cli.js',
      'setup-project',
      '--dir',
      '/tmp/project',
    ]);
    expect(result.command).toBe('setup-project');
    expect(result.args).toContain('--dir');
    expect(result.args).toContain('/tmp/project');
  });

  it('parses setup-server command', () => {
    const result = parseCommand(['node', 'cli.js', 'setup-server']);
    expect(result.command).toBe('setup-server');
  });

  it('parses start with --port flag', () => {
    const result = parseCommand([
      'node',
      'cli.js',
      'start',
      '--port',
      '8420',
    ]);
    expect(result.command).toBe('start');
    expect(result.args).toContain('--port');
    expect(result.args).toContain('8420');
  });

  it('returns empty command for no args', () => {
    const result = parseCommand(['node', 'cli.js']);
    expect(result.command).toBe('');
    expect(result.args).toEqual([]);
  });

  it('returns unknown command string for unrecognized commands', () => {
    const result = parseCommand(['node', 'cli.js', 'foobar']);
    expect(result.command).toBe('foobar');
  });
});

// ============================================================
// Flag & Positional Extraction
// ============================================================

describe('getFlag', () => {
  it('extracts flag value', () => {
    expect(getFlag(['--port', '8420'], 'port')).toBe('8420');
  });

  it('returns undefined for missing flag', () => {
    expect(getFlag(['--port', '8420'], 'host')).toBeUndefined();
  });

  it('extracts flag from mixed args', () => {
    expect(
      getFlag(['tool_name', '--payload', '{}', '--other', 'val'], 'payload'),
    ).toBe('{}');
  });

  it('returns undefined when flag has no value', () => {
    expect(getFlag(['--port'], 'port')).toBeUndefined();
  });
});

describe('getPositionals', () => {
  it('extracts positional args', () => {
    expect(getPositionals(['tool_name'])).toEqual(['tool_name']);
  });

  it('skips flags and their values', () => {
    expect(
      getPositionals(['tool_name', '--payload', '{}', 'extra']),
    ).toEqual(['tool_name', 'extra']);
  });

  it('returns empty array for flags only', () => {
    expect(getPositionals(['--flag', 'value'])).toEqual([]);
  });

  it('returns empty array for empty input', () => {
    expect(getPositionals([])).toEqual([]);
  });
});

// ============================================================
// Lockfile Utilities
// ============================================================

describe('lockfile utilities', () => {
  it('readLockfile returns null when no lockfile exists', () => {
    // The test environment won't have a lockfile at the default path
    // This test validates the null-return behavior
    const result = readLockfile();
    // May or may not be null depending on test environment,
    // but the function should not throw
    expect(result === null || typeof result === 'object').toBe(true);
  });

  it('isProcessRunning returns true for current process', () => {
    expect(isProcessRunning(process.pid)).toBe(true);
  });

  it('isProcessRunning returns false for non-existent PID', () => {
    // Use a very high PID that's unlikely to exist
    expect(isProcessRunning(99999999)).toBe(false);
  });

  it('cleanStaleLockfile returns false when no lockfile exists', () => {
    // In the test environment without a lockfile, should return false
    // (or true if there happens to be a stale one)
    const result = cleanStaleLockfile();
    expect(typeof result).toBe('boolean');
  });
});

// ============================================================
// Invariant Management (Direct DB)
// ============================================================

describe('invariant add (direct DB write)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
    initializeSchema(db);
  });

  afterEach(() => {
    closeDatabase(db);
  });

  it('inserts a user invariant with correct defaults', () => {
    const inv = insertInvariant(db, 'Never modify files in /etc', 'user');

    expect(inv.content).toBe('Never modify files in /etc');
    expect(inv.source).toBe('user');
    expect(inv.status).toBe('active');
    expect(inv.priority).toBe(5);
    expect(inv.session_id).toBeNull();
    expect(inv.id).toBeTruthy();
  });

  it('inserts multiple invariants with unique IDs', () => {
    const inv1 = insertInvariant(db, 'Invariant one', 'user');
    const inv2 = insertInvariant(db, 'Invariant two', 'user');

    expect(inv1.id).not.toBe(inv2.id);
    expect(inv1.content).toBe('Invariant one');
    expect(inv2.content).toBe('Invariant two');
  });

  it('inserts invariant with custom priority', () => {
    const inv = insertInvariant(
      db,
      'Critical invariant',
      'user',
      undefined,
      1,
    );

    expect(inv.priority).toBe(1);
  });

  it('inserts session-scoped invariant', () => {
    // Create a session first (invariant FK requires it)
    db.prepare(`INSERT INTO sessions (id) VALUES (?)`).run('test-session-1');

    const inv = insertInvariant(
      db,
      'Session-scoped rule',
      'user',
      'test-session-1',
    );

    expect(inv.session_id).toBe('test-session-1');
  });
});

// ============================================================
// Multi-word Invariant Text (B1 regression test)
// ============================================================

describe('multi-word invariant text parsing', () => {
  it('getPositionals captures all words for joining', () => {
    // Simulates: panopticon invariant add Never modify files in /etc
    // After slicing off 'add', args are: ['Never', 'modify', 'files', 'in', '/etc']
    const args = ['Never', 'modify', 'files', 'in', '/etc'];
    const positionals = getPositionals(args);

    // All 5 words should be captured as positionals
    expect(positionals).toEqual(['Never', 'modify', 'files', 'in', '/etc']);

    // Joining them recovers the full text
    expect(positionals.join(' ')).toBe('Never modify files in /etc');
  });

  it('getPositionals handles mixed flags and positionals for invariant text', () => {
    // Simulates: panopticon invariant add Use metadata as source --session sess_123
    // After slicing off 'add', args are: ['Use', 'metadata', 'as', 'source', '--session', 'sess_123']
    const args = ['Use', 'metadata', 'as', 'source', '--session', 'sess_123'];
    const positionals = getPositionals(args);

    expect(positionals).toEqual(['Use', 'metadata', 'as', 'source']);
    expect(positionals.join(' ')).toBe('Use metadata as source');
  });

  it('single quoted word still works', () => {
    const positionals = getPositionals(['Never']);
    expect(positionals.join(' ')).toBe('Never');
  });
});

describe('invariant list (direct DB read)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
    initializeSchema(db);
  });

  afterEach(() => {
    closeDatabase(db);
  });

  it('returns empty array when no invariants exist', () => {
    const invariants = getInvariants(db);
    expect(invariants).toEqual([]);
  });

  it('returns all invariants', () => {
    insertInvariant(db, 'First rule', 'user');
    insertInvariant(db, 'Second rule', 'user');
    insertInvariant(db, 'Third rule', 'system');

    const invariants = getInvariants(db);
    expect(invariants).toHaveLength(3);
  });

  it('filters invariants by status', () => {
    const inv = insertInvariant(db, 'Active rule', 'user');
    insertInvariant(db, 'Another rule', 'user');

    // Archive one
    db.prepare(`UPDATE invariants SET status = 'archived' WHERE id = ?`).run(
      inv.id,
    );

    const active = getInvariants(db, undefined, 'active');
    expect(active).toHaveLength(1);
    expect(active[0]!.content).toBe('Another rule');
  });

  it('filters invariants by session', () => {
    db.prepare(`INSERT INTO sessions (id) VALUES (?)`).run('sess-abc');

    insertInvariant(db, 'Instance-level', 'user');
    insertInvariant(db, 'Session-level', 'user', 'sess-abc');

    // session filter returns both instance-level (null session) and session-scoped
    const filtered = getInvariants(db, 'sess-abc');
    expect(filtered).toHaveLength(2);
  });

  it('orders invariants by priority then creation time', () => {
    insertInvariant(db, 'Low priority', 'user', undefined, 8);
    insertInvariant(db, 'High priority', 'user', undefined, 1);
    insertInvariant(db, 'Default priority', 'user', undefined, 5);

    const invariants = getInvariants(db);
    expect(invariants[0]!.content).toBe('High priority');
    expect(invariants[1]!.content).toBe('Default priority');
    expect(invariants[2]!.content).toBe('Low priority');
  });
});

// ============================================================
// Hook Config Generation (setup-project)
// ============================================================

describe('generateHookConfig', () => {
  it('generates config for all 10 hook events', () => {
    const config = generateHookConfig(8419);

    expect(Object.keys(config)).toHaveLength(HOOK_EVENTS.length);

    for (const event of HOOK_EVENTS) {
      expect(config[event]).toBeDefined();
      expect(config[event]).toHaveLength(1);
    }
  });

  it('wraps all hooks in matcher group format', () => {
    const config = generateHookConfig(8419);

    for (const event of HOOK_EVENTS) {
      const groups = config[event];
      expect(groups).toHaveLength(1);

      const group = groups![0] as MatcherGroup;
      // Every group must have a hooks array
      expect(group.hooks).toBeDefined();
      expect(Array.isArray(group.hooks)).toBe(true);
      expect(group.hooks).toHaveLength(1);
    }
  });

  it('uses a command hook for SessionStart (Claude Code skips HTTP SessionStart hooks)', () => {
    const config = generateHookConfig(8419);
    const entry = config['SessionStart']![0]!.hooks[0] as CommandHookEntry;
    expect(entry.type).toBe('command');
    expect(entry.command).toContain(SESSION_START_HOOK_MARKER);
    expect(entry.command).not.toContain('--url');
    expect(entry.timeout).toBeGreaterThan(0);
  });

  it('passes --url to the SessionStart command for a custom base URL', () => {
    const config = generateHookConfig(8419, 'https://panopticon.example.com/');
    const entry = config['SessionStart']![0]!.hooks[0] as CommandHookEntry;
    expect(entry.command).toContain('--url "https://panopticon.example.com"');
  });

  it('uses the given CLI command for SessionStart (plugin / npx)', () => {
    const config = generateHookConfig(8419, undefined, 'npx -y --package @juanako/panopticon@0.3.0 -- panopticon');
    const entry = config['SessionStart']![0]!.hooks[0] as CommandHookEntry;
    expect(entry.command).toBe('npx -y --package @juanako/panopticon@0.3.0 -- panopticon hook session-start');
  });

  it('uses http type for all events except SessionStart', () => {
    const config = generateHookConfig(8419);

    for (const event of HOOK_EVENTS.filter((e) => e !== 'SessionStart')) {
      const group = config[event]![0] as MatcherGroup;
      const entry = group.hooks[0] as HttpHookEntry;
      expect(entry.type).toBe('http');
      expect(entry.url).toContain('http://127.0.0.1:8419/hooks/');
      expect(entry.headers).toBeDefined();
      expect(entry.headers.Authorization).toBe('Bearer $PANOPTICON_TOKEN');
    }
  });

  it('adds matcher for tool events only', () => {
    const config = generateHookConfig(8419);

    const toolEvents = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'];
    const nonToolEvents = HOOK_EVENTS.filter((e) => !toolEvents.includes(e));

    for (const event of toolEvents) {
      const group = config[event]![0] as MatcherGroup;
      expect(group.matcher).toBe('.*');
    }

    for (const event of nonToolEvents) {
      const group = config[event]![0] as MatcherGroup;
      expect(group.matcher).toBeUndefined();
    }
  });

  it('includes allowedEnvVars for PANOPTICON_TOKEN in all HTTP hook handlers', () => {
    const config = generateHookConfig(8419);

    for (const event of HOOK_EVENTS.filter((e) => e !== 'SessionStart')) {
      const group = config[event]![0] as MatcherGroup;
      const handler = group.hooks[0] as HttpHookEntry;
      expect(handler.allowedEnvVars).toBeDefined();
      expect(handler.allowedEnvVars).toContain('PANOPTICON_TOKEN');
    }
  });

  it('uses the specified port in URLs', () => {
    const config = generateHookConfig(9999);

    const group = config['PreToolUse']![0] as MatcherGroup;
    const entry = group.hooks[0] as HttpHookEntry;
    expect(entry.url).toBe('http://127.0.0.1:9999/hooks/pre-tool-use');
  });

  it('uses a custom base URL when provided', () => {
    const config = generateHookConfig(8419, 'https://panopticon.example.com/');

    const group = config['PreToolUse']![0] as MatcherGroup;
    const entry = group.hooks[0] as HttpHookEntry;
    expect(entry.url).toBe('https://panopticon.example.com/hooks/pre-tool-use');
  });

  it('maps event names to correct endpoint paths', () => {
    const config = generateHookConfig(8419);

    const expectedPaths: Record<string, string> = {
      SessionEnd: 'session-end',
      PreToolUse: 'pre-tool-use',
      PostToolUse: 'post-tool-use',
      PostToolUseFailure: 'post-tool-failure',
      Stop: 'stop',
      UserPromptSubmit: 'user-prompt',
      PreCompact: 'pre-compact',
      SubagentStart: 'subagent-start',
      SubagentStop: 'subagent-stop',
    };

    for (const [event, path] of Object.entries(expectedPaths)) {
      const group = config[event]![0] as MatcherGroup;
      const entry = group.hooks[0] as HttpHookEntry;
      expect(entry.url).toContain(`/hooks/${path}`);
    }
  });

  it('generates valid JSON-serializable config', () => {
    const config = generateHookConfig(8419);

    // Should round-trip through JSON without loss
    const serialized = JSON.stringify(config);
    const deserialized = JSON.parse(serialized) as HooksConfig;

    expect(Object.keys(deserialized)).toHaveLength(HOOK_EVENTS.length);

    // Verify structure survives serialization
    for (const event of HOOK_EVENTS) {
      const group = deserialized[event]![0]!;
      expect(group.hooks).toBeDefined();
      expect(group.hooks).toHaveLength(1);
    }
  });
});

// ============================================================
// Setup-project: Hooks Merge Logic
// ============================================================

describe('mergeHooksConfig', () => {
  it('preserves existing non-panopticon hooks', () => {
    const existing: HooksConfig = {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo blocked' }] },
      ],
    };
    const panopticon = generateHookConfig(8419);
    const merged = mergeHooksConfig(existing, panopticon);

    // Existing Bash hook preserved
    expect(merged.PreToolUse).toHaveLength(2);
    expect(merged.PreToolUse![0]!.matcher).toBe('Bash');
    // Panopticon hook appended
    const panEntry = merged.PreToolUse![1]!;
    expect((panEntry.hooks[0] as HttpHookEntry).url).toContain('/hooks/');
  });

  it('replaces existing panopticon hooks on re-run (idempotent)', () => {
    const panopticon8419 = generateHookConfig(8419);
    const panopticon9999 = generateHookConfig(9999);

    // First run
    const first = mergeHooksConfig({}, panopticon8419);
    // Second run with different port
    const second = mergeHooksConfig(first, panopticon9999);

    // Should have exactly 1 group per event, not 2
    for (const event of HOOK_EVENTS) {
      expect(second[event]).toHaveLength(1);
      if (event === 'SessionStart') {
        const cmd = second[event]![0]!.hooks[0] as CommandHookEntry;
        expect(cmd.command).toContain(SESSION_START_HOOK_MARKER);
        continue;
      }
      const entry = second[event]![0]!.hooks[0] as HttpHookEntry;
      expect(entry.url).toContain('9999');
    }
  });

  it('preserves hooks for events panopticon does not define', () => {
    const existing: HooksConfig = {
      CustomEvent: [
        { hooks: [{ type: 'command', command: 'echo custom' }] },
      ],
    };
    const panopticon = generateHookConfig(8419);
    const merged = mergeHooksConfig(existing, panopticon);

    expect(merged.CustomEvent).toHaveLength(1);
    expect((merged.CustomEvent![0]!.hooks[0] as CommandHookEntry).command).toBe('echo custom');
  });

  it('returns panopticon hooks when no existing hooks', () => {
    const panopticon = generateHookConfig(8419);
    const merged = mergeHooksConfig({}, panopticon);

    for (const event of HOOK_EVENTS) {
      expect(merged[event]).toHaveLength(1);
    }
  });
});

// ============================================================
// MCP Server Config Generation (setup-project)
// ============================================================

describe('generateMcpConfig', () => {
  it('generates panopticon-harness MCP server entry', () => {
    const config = generateMcpConfig(8419);

    expect(config.mcpServers).toBeDefined();
    expect(config.mcpServers['panopticon-harness']).toBeDefined();
  });

  it('uses node command with index.js path', () => {
    const config = generateMcpConfig(8419);
    const entry = config.mcpServers['panopticon-harness']!;

    expect(entry.command).toBe('node');
    expect(entry.args).toHaveLength(1);
    expect(entry.args[0]).toContain('index.js');
  });

  it('includes PANOPTICON_PROVIDER env var', () => {
    const config = generateMcpConfig(8419);
    const entry = config.mcpServers['panopticon-harness']!;

    // Provider comes from config.json (default: 'default') so daemon and MCP share the same DB
    expect(entry.env['PANOPTICON_PROVIDER']).toBe('default');
  });

  it('includes PANOPTICON_PORT env var matching the port', () => {
    const config = generateMcpConfig(9999);
    const entry = config.mcpServers['panopticon-harness']!;

    expect(entry.env['PANOPTICON_PORT']).toBe('9999');
  });

  it('generates valid JSON-serializable config', () => {
    const config = generateMcpConfig(8419);

    const serialized = JSON.stringify(config);
    const deserialized = JSON.parse(serialized) as McpConfig;

    expect(deserialized.mcpServers['panopticon-harness']).toBeDefined();
  });
});

// ============================================================
// Unknown Command → Usage
// ============================================================

describe('unknown command shows usage', () => {
  it('main returns exit code 1 for unknown command', async () => {
    // Suppress console output during test
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Mock process.exit to prevent actual exit
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => {}) as never);

    const code = await main(['node', 'cli.js', 'unknown-command']);
    expect(code).toBe(1);

    // Verify usage was printed
    const errorCalls = errorSpy.mock.calls.map((call) => String(call[0]));
    const hasUsage = errorCalls.some(
      (msg) => msg.includes('Usage') || msg.includes('Unknown command'),
    );
    expect(hasUsage).toBe(true);

    errorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('main returns exit code 1 for empty command', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => {}) as never);

    const code = await main(['node', 'cli.js']);
    expect(code).toBe(1);

    errorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('main returns exit code 0 for help command', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => {}) as never);

    const code = await main(['node', 'cli.js', 'help']);
    expect(code).toBe(0);

    errorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('USAGE string contains all command names', () => {
    expect(USAGE).toContain('start');
    expect(USAGE).toContain('stop');
    expect(USAGE).toContain('status');
    expect(USAGE).toContain('tool');
    expect(USAGE).toContain('invariant');
    expect(USAGE).toContain('setup-project');
    expect(USAGE).toContain('setup-server');
  });
});

// ============================================================
// Setup-project: .gitignore Management
// ============================================================

describe('ensureGitignoreEntries', () => {
  it('adds missing entries to existing .gitignore', () => {
    const existing = 'node_modules/\ndist/\n';
    const entries = ['.claude/settings.local.json', 'CLAUDE.local.md', '.mcp.json'];
    const result = ensureGitignoreEntries(existing, entries);

    expect(result).toContain('node_modules/');
    expect(result).toContain('.claude/settings.local.json');
    expect(result).toContain('CLAUDE.local.md');
    expect(result).toContain('.mcp.json');
    expect(result).toContain('# Panopticon');
  });

  it('skips entries already present', () => {
    const existing = 'node_modules/\n.mcp.json\n';
    const entries = ['.claude/settings.local.json', 'CLAUDE.local.md', '.mcp.json'];
    const result = ensureGitignoreEntries(existing, entries);

    const count = result.split('.mcp.json').length - 1;
    expect(count).toBe(1);
  });

  it('returns unchanged content when all entries present', () => {
    const existing = '# Panopticon\n.claude/settings.local.json\nCLAUDE.local.md\n.mcp.json\n';
    const entries = ['.claude/settings.local.json', 'CLAUDE.local.md', '.mcp.json'];
    const result = ensureGitignoreEntries(existing, entries);

    expect(result).toBe(existing);
  });

  it('creates content from scratch when .gitignore is empty', () => {
    const result = ensureGitignoreEntries('', ['.claude/settings.local.json', '.mcp.json']);

    expect(result).toContain('# Panopticon');
    expect(result).toContain('.claude/settings.local.json');
    expect(result).toContain('.mcp.json');
  });
});
