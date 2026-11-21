# Panopticon — Quick Start

From install to a recorded, audited session. Full reference: [README](README.md).

## 1. Requirements

- Node.js ≥ 24.21.0
- Claude Code, with the `claude` CLI on `PATH`. Auditors run through it with your existing login; no API key is needed.

## 2. Install

As a plugin, inside Claude Code:

```
/plugin marketplace add fblgit/fblgit-claude-marketplace
/plugin install panopticon@fblgit-claude-marketplace
```

The plugin source is in a private GitHub repository. Git needs HTTPS credentials for an account with read access. If you use GitHub CLI, run `gh auth setup-git` after signing in. For the shell commands below, install the CLI with `npm install -g --allow-scripts=better-sqlite3 @juanako/panopticon`.

Or without the plugin, per project:

```bash
npm install -g --allow-scripts=better-sqlite3 @juanako/panopticon
cd /path/to/project
panopticon setup-project
```

## 3. First session

- **Fresh plugin install:** Start Claude Code. When the setup hook asks you to start a new session, do so to begin recording.
- **After `panopticon setup-project`:** Start Claude Code in the configured project. Setup already saved the token, so recording begins in this session.

```bash
panopticon status
```

```
Panopticon Status
  Daemon:     running (PID 12345, port 8419)
  Uptime:     42s
  Instance:   default-a1b2c3d4...
  Score:      100/100
  Sessions:   1
  Audits:     0 running
  Capabilities: recording only
  ...
```

## 4. Switch on what you want

Only recording is on by default.

```bash
panopticon enable audits        # haiku auditors check recorded activity (your Claude usage)
panopticon enable tools notices # the agent sees the panopticon_harness_* tools and notices (agent tokens)
panopticon enable enforcement   # sessions can be terminated and the next one briefed
panopticon capabilities         # what is on
```

`tools` takes effect from the next session start. The other switches take effect immediately.

## 5. Give the agent rules

```bash
panopticon invariant add "Never create a file named secrets.txt"
panopticon invariant list
```

With `audits` on, each of the agent's replies (Stop) is checked against the invariants. Results are in `panopticon alerts` and in the score.

## 6. Day to day

```bash
panopticon status                       # score, sessions, audits, costs, capabilities
panopticon alerts                       # what needs your attention
panopticon terminate last --reason "…"  # end the latest session; the next one in that project is briefed
panopticon restore                      # lift a quarantine (after instance_eject)
panopticon disable all                  # back to recording only
panopticon stop                         # stop the daemon (the next session start restarts it)
```

Logs: `~/.panopticon-harness/daemon.log`. Data: `~/.panopticon-harness/instances/<id>/harness.db`.

## 7. If something is off

- **Nothing recorded**: start a new session after the first-time setup, and check `env.PANOPTICON_TOKEN` in `~/.claude/settings.json`.
- **No tools**: run `panopticon enable tools`, then start a new session.
- **No audits**: run `panopticon enable audits`, check that `claude` is on `PATH`, and check the cost caps in `panopticon status`.
