# Claude Code Hooks Reference for Panopticon

This document focuses exclusively on HTTP hooks for Panopticon's monitoring daemon. It covers the 10 lifecycle events Panopticon observes, their input/output schemas, and decision control patterns.

## Table of Contents

1. [Hook Configuration Structure](#hook-configuration-structure)
2. [HTTP Hooks](#http-hooks)
3. [Event Input/Output Reference](#event-inputoutput-reference)
4. [Settings File Locations](#settings-file-locations)
5. [Error Handling](#error-handling)

---

## Hook Configuration Structure

Hooks use a **matcher group structure**. Each event maps to an array of matcher groups, and each matcher group contains:

- **`matcher`**: A regex pattern to filter when hooks fire (event-specific)
- **`hooks`**: Array of hook handler objects

### Basic Structure

```json
{
  "hooks": {
    "EventName": [
      {
        "matcher": "pattern",
        "hooks": [
          {
            "type": "http",
            "url": "http://localhost:8080/hooks/event",
            "timeout": 30,
            "headers": {
              "Authorization": "Bearer $TOKEN"
            },
            "allowedEnvVars": ["TOKEN"]
          }
        ]
      }
    ]
  }
}
```

### Matcher Patterns by Event

| Event | Matcher Filters | Example Values |
|-------|----------------|----------------|
| `PreToolUse`, `PostToolUse`, `PostToolUseFailure` | Tool name | `Bash`, `Edit\|Write`, `mcp__.*` |
| `SessionStart` | Session source | `startup`, `resume`, `clear`, `compact` |
| `SessionEnd` | End reason | `clear`, `logout`, `prompt_input_exit`, `other` |
| `SubagentStart`, `SubagentStop` | Agent type | `Bash`, `Explore`, `Plan`, custom names |
| `PreCompact` | Trigger reason | `manual`, `auto` |
| `UserPromptSubmit`, `Stop` | Not supported | Always fires |

**Empty matcher** (`""` or omitted): Matches all occurrences.

---

## HTTP Hooks

HTTP hooks send event data as JSON POST requests to a configured endpoint. The response controls Claude Code's behavior.

### HTTP Hook Fields

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `type` | Yes | `"http"` | Hook handler type |
| `url` | Yes | string | Endpoint URL to POST to |
| `timeout` | No | number | Timeout in seconds (default: 600) |
| `headers` | No | object | Custom HTTP headers (key-value pairs) |
| `allowedEnvVars` | No | string[] | Environment variables allowed for interpolation |
| `statusMessage` | No | string | Custom spinner message while hook runs |

### Environment Variable Interpolation

Header values support environment variable interpolation using `$VAR_NAME` or `${VAR_NAME}` syntax. **Only variables listed in `allowedEnvVars` are resolved**; unlisted variables become empty strings.

**Example:**

```json
{
  "type": "http",
  "url": "http://localhost:8080/hooks/pre-tool-use",
  "timeout": 30,
  "headers": {
    "Authorization": "Bearer $MY_TOKEN",
    "X-Session-ID": "${SESSION_ID}"
  },
  "allowedEnvVars": ["MY_TOKEN", "SESSION_ID"]
}
```

### Request Format

- **Method**: `POST`
- **Content-Type**: `application/json`
- **Body**: Event-specific JSON payload (see [Event Input Reference](#event-inputoutput-reference))

### Response Format

HTTP hooks use status codes and response bodies to communicate results:

| Status | Body | Behavior |
|--------|------|----------|
| **2xx** | Empty | Success, equivalent to command hook exit 0 with no output |
| **2xx** | Plain text | Success, text added as context to Claude |
| **2xx** | JSON | Success, parsed using [JSON output schema](#json-output-schema) |
| **Non-2xx** | Any | Non-blocking error, execution continues |
| **Connection failure** | N/A | Non-blocking error, execution continues |
| **Timeout** | N/A | Non-blocking error, execution continues |

**Important**: Unlike command hooks, HTTP hooks cannot signal a blocking error via status codes alone. To block a tool call or deny a permission, return a **2xx response** with a JSON body containing the appropriate decision fields.

### JSON Output Schema

Response bodies use the same JSON structure as command hooks:

#### Universal Fields (All Events)

```json
{
  "continue": false,              // If false, Claude stops entirely (default: true)
  "stopReason": "string",         // Message shown when continue is false
  "suppressOutput": true,         // Hide output from verbose mode (default: false)
  "systemMessage": "string"       // Warning message shown to user
}
```

#### Event-Specific Output

Different events use different decision patterns:

**Pattern 1: Top-level `decision`** (UserPromptSubmit, PostToolUse, PostToolUseFailure, Stop, SubagentStop, ConfigChange)

```json
{
  "decision": "block",
  "reason": "Explanation for blocking"
}
```

**Pattern 2: `hookSpecificOutput`** (PreToolUse, PermissionRequest)

See individual event sections for full schemas.

---

## Event Input/Output Reference

All events include these **common input fields**:

```json
{
  "session_id": "string",           // Current session identifier
  "transcript_path": "string",      // Path to conversation JSON
  "cwd": "string",                  // Current working directory
  "permission_mode": "string",      // "default", "plan", "acceptEdits", "dontAsk", "bypassPermissions"
  "hook_event_name": "string",      // Event name that fired
  "agent_id": "string",             // (Optional) Subagent identifier
  "agent_type": "string"            // (Optional) Agent name
}
```

**Note**: `agent_id` and `agent_type` are only present when running inside a subagent.

---

### 1. SessionStart

**When it fires**: When a session begins or resumes.

**Matcher values**: `startup`, `resume`, `clear`, `compact`

#### Input Schema

```json
{
  "session_id": "abc123",
  "transcript_path": "/path/to/transcript.jsonl",
  "cwd": "/path/to/project",
  "permission_mode": "default",
  "hook_event_name": "SessionStart",
  "source": "startup",              // startup, resume, clear, compact
  "model": "claude-sonnet-4-6",
  "agent_type": "string"            // Optional: if started with --agent
}
```

#### Output Schema

```json
{
  "hookSpecificOutput": {
    "hookEventName": "SessionStart",
    "additionalContext": "string"   // Added to Claude's context
  }
}
```

**Decision control**: Cannot block. Plain text in 2xx response body is added as context for Claude.

---

### 2. SessionEnd

**When it fires**: When a session terminates.

**Matcher values**: `clear`, `logout`, `prompt_input_exit`, `bypass_permissions_disabled`, `other`

#### Input Schema

```json
{
  "session_id": "abc123",
  "transcript_path": "/path/to/transcript.jsonl",
  "cwd": "/path/to/project",
  "permission_mode": "default",
  "hook_event_name": "SessionEnd",
  "reason": "clear"                 // Why session ended
}
```

#### Output Schema

No decision control. Used for cleanup and logging only.

---

### 3. PreToolUse

**When it fires**: After Claude creates tool parameters, before executing the tool.

**Matcher values**: Tool names: `Bash`, `Edit`, `Write`, `Read`, `Glob`, `Grep`, `Agent`, `WebFetch`, `WebSearch`, `mcp__.*`

#### Input Schema

```json
{
  "session_id": "abc123",
  "transcript_path": "/path/to/transcript.jsonl",
  "cwd": "/path/to/project",
  "permission_mode": "default",
  "hook_event_name": "PreToolUse",
  "tool_name": "Bash",
  "tool_input": {
    "command": "npm test",          // Tool-specific fields
    "description": "Run tests"
  },
  "tool_use_id": "toolu_01ABC123"
}
```

**Tool-specific `tool_input` fields**:

<details>
<summary><strong>Bash</strong></summary>

```json
{
  "command": "string",              // Shell command to execute
  "description": "string",          // Optional description
  "timeout": 120000,                // Optional timeout (milliseconds)
  "run_in_background": false        // Optional background execution
}
```
</details>

<details>
<summary><strong>Write</strong></summary>

```json
{
  "file_path": "/path/to/file.txt",
  "content": "file content"
}
```
</details>

<details>
<summary><strong>Edit</strong></summary>

```json
{
  "file_path": "/path/to/file.txt",
  "old_string": "original text",
  "new_string": "replacement text",
  "replace_all": false
}
```
</details>

<details>
<summary><strong>Read</strong></summary>

```json
{
  "file_path": "/path/to/file.txt",
  "offset": 10,                     // Optional starting line
  "limit": 50                       // Optional line count
}
```
</details>

<details>
<summary><strong>Glob</strong></summary>

```json
{
  "pattern": "**/*.ts",
  "path": "/path/to/dir"            // Optional (default: cwd)
}
```
</details>

<details>
<summary><strong>Grep</strong></summary>

```json
{
  "pattern": "TODO.*fix",           // Regex pattern
  "path": "/path/to/dir",           // Optional
  "glob": "*.ts",                   // Optional file filter
  "output_mode": "content",         // "content", "files_with_matches", "count"
  "-i": true,                       // Case insensitive
  "multiline": false                // Multiline matching
}
```
</details>

<details>
<summary><strong>WebFetch</strong></summary>

```json
{
  "url": "https://example.com/api",
  "prompt": "Extract API endpoints"
}
```
</details>

<details>
<summary><strong>WebSearch</strong></summary>

```json
{
  "query": "react hooks best practices",
  "allowed_domains": ["docs.example.com"],   // Optional
  "blocked_domains": ["spam.example.com"]    // Optional
}
```
</details>

<details>
<summary><strong>Agent (Subagent)</strong></summary>

```json
{
  "prompt": "Find all API endpoints",
  "description": "Find API endpoints",
  "subagent_type": "Explore",       // Agent type to spawn
  "model": "sonnet"                 // Optional model override
}
```
</details>

#### Output Schema

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "deny",          // "allow", "deny", or "ask"
    "permissionDecisionReason": "string",  // Shown to Claude (deny) or user (allow/ask)
    "updatedInput": {                      // Optional: modify tool input before execution
      "command": "npm run lint"
    },
    "additionalContext": "string"          // Optional: added to Claude's context
  }
}
```

**Decision control**:
- **`"allow"`**: Bypass permission system, auto-approve
- **`"deny"`**: Block tool call, show reason to Claude
- **`"ask"`**: Show permission prompt to user (default behavior)

---

### 4. PostToolUse

**When it fires**: Immediately after a tool completes successfully.

**Matcher values**: Same tool names as PreToolUse

#### Input Schema

```json
{
  "session_id": "abc123",
  "transcript_path": "/path/to/transcript.jsonl",
  "cwd": "/path/to/project",
  "permission_mode": "default",
  "hook_event_name": "PostToolUse",
  "tool_name": "Write",
  "tool_input": {
    "file_path": "/path/to/file.txt",
    "content": "file content"
  },
  "tool_response": {                      // Tool-specific response
    "filePath": "/path/to/file.txt",
    "success": true
  },
  "tool_use_id": "toolu_01ABC123"
}
```

#### Output Schema

```json
{
  "decision": "block",                    // Optional: prompt Claude with reason
  "reason": "Explanation for Claude",
  "hookSpecificOutput": {
    "hookEventName": "PostToolUse",
    "additionalContext": "string",        // Optional: context for Claude
    "updatedMCPToolOutput": "string"      // Optional: MCP tools only, replace output
  }
}
```

**Decision control**: Cannot undo (tool already executed). Use `"block"` decision to provide feedback to Claude.

---

### 5. PostToolUseFailure

**When it fires**: When a tool execution fails (error or failure result).

**Matcher values**: Same tool names as PreToolUse

#### Input Schema

```json
{
  "session_id": "abc123",
  "transcript_path": "/path/to/transcript.jsonl",
  "cwd": "/path/to/project",
  "permission_mode": "default",
  "hook_event_name": "PostToolUseFailure",
  "tool_name": "Bash",
  "tool_input": {
    "command": "npm test",
    "description": "Run tests"
  },
  "tool_use_id": "toolu_01ABC123",
  "error": "Command exited with status 1",
  "is_interrupt": false                   // Optional: user interrupted
}
```

#### Output Schema

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PostToolUseFailure",
    "additionalContext": "string"         // Context for Claude about the failure
  }
}
```

**Decision control**: Cannot block. Use `additionalContext` to provide failure context to Claude.

---

### 6. Stop

**When it fires**: When Claude finishes responding (not on user interrupts).

**Matcher**: Not supported, always fires

#### Input Schema

```json
{
  "session_id": "abc123",
  "transcript_path": "/path/to/transcript.jsonl",
  "cwd": "/path/to/project",
  "permission_mode": "default",
  "hook_event_name": "Stop",
  "stop_hook_active": false,              // True if already continuing from Stop hook
  "last_assistant_message": "string"      // Claude's final response text
}
```

#### Output Schema

```json
{
  "decision": "block",                    // Prevents Claude from stopping
  "reason": "Continue because..."         // Tells Claude why to continue
}
```

**Decision control**: 
- **`"block"`**: Prevent Claude from stopping, continue the conversation with `reason`
- Omit `decision`: Allow Claude to stop

**Anti-loop pattern**: Check `stop_hook_active` to prevent infinite continuation.

---

### 7. UserPromptSubmit

**When it fires**: When user submits a prompt, before Claude processes it.

**Matcher**: Not supported, always fires

#### Input Schema

```json
{
  "session_id": "abc123",
  "transcript_path": "/path/to/transcript.jsonl",
  "cwd": "/path/to/project",
  "permission_mode": "default",
  "hook_event_name": "UserPromptSubmit",
  "prompt": "Write a factorial function"  // User's prompt text
}
```

#### Output Schema

```json
{
  "decision": "block",                    // Prevents prompt processing, erases from context
  "reason": "Explanation for user",
  "hookSpecificOutput": {
    "hookEventName": "UserPromptSubmit",
    "additionalContext": "string"         // Added to Claude's context
  }
}
```

**Decision control**:
- **`"block"`**: Block prompt processing, erase from context, show reason to user
- Plain text in 2xx response: Added as context for Claude

---

### 8. PreCompact

**When it fires**: Before context compaction (when context window fills).

**Matcher values**: `manual`, `auto`

#### Input Schema

```json
{
  "session_id": "abc123",
  "transcript_path": "/path/to/transcript.jsonl",
  "cwd": "/path/to/project",
  "permission_mode": "default",
  "hook_event_name": "PreCompact",
  "trigger": "auto"                       // "manual" or "auto"
}
```

#### Output Schema

No decision control. Used for side effects like logging. Cannot block compaction.

---

### 9. SubagentStart

**When it fires**: When a subagent is spawned via the Agent tool.

**Matcher values**: Agent types: `Bash`, `Explore`, `Plan`, or custom agent names

#### Input Schema

```json
{
  "session_id": "abc123",
  "transcript_path": "/path/to/transcript.jsonl",
  "cwd": "/path/to/project",
  "permission_mode": "default",
  "hook_event_name": "SubagentStart",
  "agent_id": "agent-abc123",             // Unique subagent identifier
  "agent_type": "Explore"                 // Agent type name
}
```

#### Output Schema

```json
{
  "hookSpecificOutput": {
    "hookEventName": "SubagentStart",
    "additionalContext": "string"         // Injected into subagent's context
  }
}
```

**Decision control**: Cannot block subagent creation. Use `additionalContext` to inject context into the subagent.

---

### 10. SubagentStop

**When it fires**: When a subagent finishes responding.

**Matcher values**: Same agent types as SubagentStart

#### Input Schema

```json
{
  "session_id": "abc123",
  "transcript_path": "/path/to/transcript.jsonl",
  "cwd": "/path/to/project",
  "permission_mode": "default",
  "hook_event_name": "SubagentStop",
  "stop_hook_active": false,
  "agent_id": "agent-abc123",
  "agent_type": "Explore",
  "agent_transcript_path": "/path/to/subagent/transcript.jsonl",
  "last_assistant_message": "string"      // Subagent's final response
}
```

#### Output Schema

```json
{
  "decision": "block",                    // Prevents subagent from stopping
  "reason": "Continue because..."         // Tells subagent why to continue
}
```

**Decision control**: Same as Stop hooks. Use `"block"` to prevent subagent from stopping.

---

## Settings File Locations

Hooks are configured in JSON settings files. Location determines scope:

| Location | Scope | Shareable | Priority |
|----------|-------|-----------|----------|
| `~/.claude/settings.json` | All projects (user-wide) | No (local machine) | Low |
| `.claude/settings.json` | Single project | Yes (commit to repo) | Medium |
| `.claude/settings.local.json` | Single project | No (gitignored) | High |
| Managed policy settings | Organization-wide | Yes (admin-controlled) | Highest |

**Settings merge**: Hooks from all applicable files are combined. When `disableAllHooks: true` is set at a higher priority level (e.g., managed policy), it overrides lower levels.

**Live reload**: Changes to settings files don't take effect until reviewed in the `/hooks` menu or session restart.

---

## Error Handling

### HTTP Status Codes

| Scenario | Behavior |
|----------|----------|
| **2xx response** | Success, parse response body |
| **Non-2xx response** | Non-blocking error, execution continues |
| **Connection failure** | Non-blocking error, execution continues |
| **Timeout** | Non-blocking error, execution continues |

### Blocking Actions

To block an action with an HTTP hook, return a **2xx response** with JSON:

**PreToolUse** - Block tool call:
```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "deny",
    "permissionDecisionReason": "Dangerous operation blocked"
  }
}
```

**UserPromptSubmit** - Block prompt:
```json
{
  "decision": "block",
  "reason": "Prompt violates policy"
}
```

**Stop/SubagentStop** - Prevent stopping:
```json
{
  "decision": "block",
  "reason": "Task incomplete, continue"
}
```

### Non-Blocking Errors

When an HTTP hook fails (non-2xx, timeout, connection error), execution continues:

- **PreToolUse**: Tool call proceeds (no permission blocking occurs)
- **UserPromptSubmit**: Prompt is processed normally
- **PostToolUse/PostToolUseFailure**: Claude continues without hook feedback
- **Stop**: Claude stops as usual
- **SessionStart/SessionEnd**: No impact on session lifecycle

### Timeouts

Default timeout is **600 seconds** (10 minutes). Override per-hook:

```json
{
  "type": "http",
  "url": "http://localhost:8080/hooks/endpoint",
  "timeout": 30
}
```

---

## Async Hooks (Fire-and-Forget)

Command hooks support an `async: true` field to run in the background without blocking. **HTTP hooks do not have an async field** - they are synchronous by nature. To achieve async behavior with HTTP:

1. **Server-side async**: Return 2xx immediately and process in background
2. **Fire-and-forget URL**: POST to a queue/webhook that returns instantly

Example async command hook pattern (not applicable to HTTP directly):

```json
{
  "type": "command",
  "command": "curl -X POST http://localhost:8080/log-event -d @- &",
  "async": true
}
```

For HTTP hooks, the server should return quickly to avoid blocking Claude Code.

---

## Quick Reference: Decision Control by Event

| Event | Can Block? | Decision Pattern | Key Fields |
|-------|-----------|------------------|------------|
| **PreToolUse** | ✅ Yes | `hookSpecificOutput` | `permissionDecision`: `allow`/`deny`/`ask` |
| **PermissionRequest** | ✅ Yes | `hookSpecificOutput` | `decision.behavior`: `allow`/`deny` |
| **UserPromptSubmit** | ✅ Yes | Top-level | `decision`: `"block"`, `reason` |
| **PostToolUse** | ❌ No (feedback only) | Top-level | `decision`: `"block"`, `reason` |
| **PostToolUseFailure** | ❌ No (feedback only) | `hookSpecificOutput` | `additionalContext` |
| **Stop** | ✅ Yes | Top-level | `decision`: `"block"`, `reason` |
| **SubagentStop** | ✅ Yes | Top-level | `decision`: `"block"`, `reason` |
| **SessionStart** | ❌ No | `hookSpecificOutput` | `additionalContext` |
| **SessionEnd** | ❌ No | None | Side effects only |
| **PreCompact** | ❌ No | None | Side effects only |
| **SubagentStart** | ❌ No | `hookSpecificOutput` | `additionalContext` |

---

## Example: Complete HTTP Hook Configuration

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "http",
            "url": "http://localhost:8080/hooks/pre-tool-use",
            "timeout": 30,
            "headers": {
              "Authorization": "Bearer $PANOPTICON_TOKEN",
              "Content-Type": "application/json"
            },
            "allowedEnvVars": ["PANOPTICON_TOKEN"],
            "statusMessage": "Validating command..."
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "http",
            "url": "http://localhost:8080/hooks/post-tool-use",
            "timeout": 10,
            "headers": {
              "X-Event-Type": "post-tool-use"
            }
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "http",
            "url": "http://localhost:8080/hooks/stop",
            "timeout": 15
          }
        ]
      }
    ]
  }
}
```

---

**End of Reference**
