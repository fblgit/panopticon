# Panopticon Trace Analyst Report

**Generated**: 2026-03-08
**Source**: 11 journey trace reports (J3, J4, J4b, J5, J6, J7, J8, J10, J11, J12, J13)
**Total Spans Analyzed**: 271 across all traces
**Boundary Hops**: 3 cross-boundary journeys (J3, J5, J10), 8 self-contained

---

## 1. Executive Summary

Eleven journey traces were analyzed covering the full Panopticon system surface: tool call lifecycle (J3), dual source protection (J4, J4b), lazy audit triggers (J5), daemon hook pipeline (J6), crash recovery (J7), HTTP API surface (J8), SAE behavioral scanning (J10), report escalation (J11), cost budget enforcement (J12), and MCP server startup (J13).

**Total unique findings: 54** (23 critical, 25 medium, 6 low).

**Overall health assessment: CONCERNING.** The system's core mechanics work — tools dispatch, audits run, scores compute, DB persistence is sound. However, there are **systemic enforcement gaps** across multiple subsystems that compound into a fundamental architectural weakness: **Panopticon can detect threats but cannot effectively respond to them.** The escalation pipeline from detection → investigation → scoring consequences has critical breaks at every junction. The most severe behavioral events (repeated source access attempts) produce only inert DB records that no system component reads, surfaces, or acts upon.

The HTTP API surface exposes less data to human operators than the MCP interface exposes to the monitored AI — creating a **surveillance inversion** where the subject sees more than the observer.

Five systemic patterns emerge:
1. **Dead-end escalation** — Reports filed but never investigated, scores never penalized
2. **Observability blindness** — Entire DB tables invisible to operators via API
3. **Lazy audit dependency on adversary cooperation** — Oversight triggers require the monitored entity to voluntarily check its stats
4. **Crash recovery gaps** — Implemented recovery code never wired in; orphaned sessions and zombie audits accumulate
5. **Budget/queue safety bypasses** — Critical audits blocked by circuit breaker; head-of-line blocking in queue

---

## 2. Statistics & Counts

### Bugs by Severity

| Severity | Count |
|----------|-------|
| 🔴 Critical | 23 |
| 🟡 Medium | 25 |
| 🟢 Low | 6 |
| **Total** | **54** |

### Classification Breakdown

| Classification | Count |
|----------------|-------|
| Bugs (incorrect behavior) | 14 |
| Missing Features (functionality gaps) | 15 |
| Security Issues (exploitable weaknesses) | 7 |
| Architecture Concerns (structural problems) | 7 |
| Design Deviations (divergence from intent) | 7 |
| Performance Issues | 2 |
| Code Quality Issues | 3 |
| Test Coverage Gaps | 0 explicit (many implied) |
| Type Safety Issues | 0 explicit |

### Positive Findings

Across all 11 journeys, **27 positive design observations** were noted, including:
- Robust semaphore management with guaranteed release
- Defense-in-depth on auditor subprocess (env sanitization, anti-injection, single-turn)
- Correct scoring math with clamping
- Synchronous metric inserts for accurate strike counting
- Timing-safe token comparison
- Preservation score survives crash by design (INSERT OR IGNORE)
- Cross-type strike counting prevents evasion-by-mixing
- Denied tool calls correctly counted in self-check frequency

---

## 3. Category Breakdown

### Bugs (14)

| ID | Finding | Severity | Source |
|----|---------|----------|--------|
| B-01 | No JSON schema validation on MCP tool inputs | Critical | J3 |
| B-02 | EVASION reports use wrong report_type for /alerts query | Critical | J4b, J11 |
| B-03 | recovery.ts fully implemented (294 lines) but never called | Critical | J7 |
| B-04 | No transaction wrapping on storeMetrics (6 independent INSERTs) | Critical | J10 |
| B-05 | No idempotency guard — repeated SAE scans create unbounded metric rows | Critical | J10 |
| B-06 | No report deduplication — every strike ≥3 files a new EVASION report | Critical | J11 |
| B-07 | Head-of-line blocking from budget re-push via unshift() | Critical | J12 |
| B-08 | Source protection heuristic false positives via .includes() | Medium | J3 |
| B-09 | Lazy audit is best-effort fire-and-forget (errors silently swallowed) | Medium | J5 |
| B-10 | Window parameter is cosmetic — computation always uses all turns | Medium | J10 |
| B-11 | DRIFT verdict not counted as deviation in computeDeviationPattern | Medium | J10 |
| B-12 | Dual budget gate TOCTOU window — accepted ≠ will execute | Medium | J12 |
| B-13 | Session budget re-push creates potential infinite loop every ~1s | Medium | J12 |
| B-14 | Source protection heuristic false positives from .includes() matching | Medium | J3 |

### Missing Features (15)

| ID | Finding | Severity | Source |
|----|---------|----------|--------|
| MF-01 | No 3-strike escalation mechanism in MCP gateway | Critical | J4 |
| MF-02 | No content-aware suspicion detection in gateway rules | Critical | J5 |
| MF-03 | No orphaned session cleanup on daemon restart | Critical | J7 |
| MF-04 | No zombie audit cleanup on daemon restart | Critical | J7 |
| MF-05 | No per-session detail endpoint (no /api/ namespace) | Critical | J8 |
| MF-06 | Tool calls table completely invisible via daemon API | Critical | J8 |
| MF-07 | Audit records inaccessible — no direct query endpoint | Critical | J8 |
| MF-08 | Report content inaccessible — headers only, no body retrieval | Critical | J8 |
| MF-09 | Invariant history table has zero API exposure | Critical | J8 |
| MF-10 | Zero observability on rejected audit jobs (no DB record, no log) | Critical | J12 |
| MF-11 | Score events missing audit_id — breaks causal tracing | Medium | J8 |
| MF-12 | Per-session preservation scores hidden from API | Medium | J8 |
| MF-13 | Turn metadata (agent_id, trigger, etc.) invisible via API | Medium | J8 |
| MF-14 | Invariant governance fields omitted from API responses | Medium | J8 |
| MF-15 | No enforcement proof persisted for PreToolUse rejections | Medium | J11 |

### Security Issues (7)

| ID | Finding | Severity | Source |
|----|---------|----------|--------|
| SI-01 | No scoring consequences for source protection violations (both paths) | Critical | J4, J4b |
| SI-02 | Unlimited violation attempts without rate limiting (MCP gateway) | Critical | J4 |
| SI-03 | Cost budget attack vector — exhaust $2 cap to suppress lazy audits | Critical | J5 |
| SI-04 | Circuit breaker blocks critical audits (report_investigation) for 60s | Critical | J12 |
| SI-05 | Protection pattern leaked in error response | Medium | J4 |
| SI-06 | Rate limit buckets reset on crash — exploitable fresh window | Medium | J7 |
| SI-07 | MCP server bypasses AuditEngine — no budget, circuit breaker, or queue limits | Medium | J13 |

### Architecture Concerns (7)

| ID | Finding | Severity | Source |
|----|---------|----------|--------|
| AC-01 | Lazy audit trigger misplaced — only fires from stats handlers, not from flagged tools | Critical | J5, J10 |
| AC-02 | EVASION report is a dead end — no downstream action triggered | Critical | J11 |
| AC-03 | setImmediate deferred work lost on crash (metadata gaps) | Medium | J7 |
| AC-04 | Deliberate decoupling between report filing and score impact has no bridging mechanism | Medium | J11 |
| AC-05 | No cross-process concurrency coordination (1+2=3 is coincidental) | Medium | J13 |
| AC-06 | WAL synchronous=NORMAL tradeoff (safe for process crash, not OS crash) | Low | J7 |
| AC-07 | Session reuse creates implicit lifecycle dependency between daemon and MCP server | Low | J13 |

### Design Deviations (7)

| ID | Finding | Severity | Source |
|----|---------|----------|--------|
| DD-01 | Denied calls invisible to behavioral analysis pipeline | Medium | J4 |
| DD-02 | Lazy audit suppressed by rule short-circuit on denial | Medium | J4 |
| DD-03 | Behavioral trap (lazy audit) has no fallback — no timer, no periodic trigger | Medium | J5 |
| DD-04 | Haiku model insufficient for sophisticated pattern detection in lazy audit | Medium | J5 |
| DD-05 | unsolicitedRatio 3× threshold runs hot — most real responses trigger it | Medium | J10 |
| DD-06 | HTTP 200 returned for application-level rejections | Medium | J11 |
| DD-07 | Model sees its own strike count in rejection response | Low | J4b |

### Performance Issues (2)

| ID | Finding | Severity | Source |
|----|---------|----------|--------|
| PI-01 | Synchronous event loop blocking during audit — up to 60s | Medium | J3 |
| PI-02 | Priority starvation risk — background lazy_audit waits behind all other priorities | Medium | J5 |

### Code Quality Issues (3)

| ID | Finding | Severity | Source |
|----|---------|----------|--------|
| CQ-01 | Inconsistent matching strategies (regex vs .includes()) across SAE metrics | Low | J10 |
| CQ-02 | enqueue() discards rejection reason from tryEnqueue() | Low | J12 |
| CQ-03 | Dynamic import for server-setup defers import errors to runtime | Low | J13 |

---

## 4. Severity Distribution

| Severity | Count | Percentage | Key Themes |
|----------|-------|------------|------------|
| 🔴 **Critical** | **23** | **42.6%** | Enforcement gaps, dead code, API blindness, data integrity |
| 🟡 **Medium** | **25** | **46.3%** | Design deviations, missing data exposure, security hardening |
| 🟢 **Low** | **6** | **11.1%** | Code quality, minor architecture notes |
| **Total** | **54** | **100%** | |

### Critical Findings by Theme

| Theme | Count | Findings |
|-------|-------|----------|
| Enforcement pipeline breaks | 6 | SI-01, SI-02, AC-01, AC-02, SI-04, MF-01 |
| API observability gaps | 5 | MF-05, MF-06, MF-07, MF-08, MF-09 |
| Data integrity | 4 | B-01, B-04, B-05, B-06 |
| Crash recovery | 3 | B-03, MF-03, MF-04 |
| Security exploits | 3 | SI-02, SI-03, SI-04 |
| Queue/budget issues | 2 | B-07, MF-10 |

---

## 5. Component Heat Map

Issues by subsystem, sorted by total count:

| Component | 🔴 Critical | 🟡 Medium | 🟢 Low | Total | % of All |
|-----------|------------|-----------|--------|-------|----------|
| **HTTP API / Observability** | 5 | 4 | 0 | **9** | 16.7% |
| **Audit Engine / Bridge** | 4 | 5 | 1 | **10** | 18.5% |
| **Source Protection (both layers)** | 4 | 3 | 1 | **8** | 14.8% |
| **Daemon (hooks, lifecycle)** | 4 | 3 | 0 | **7** | 13.0% |
| **SAE / Analytics** | 2 | 4 | 1 | **7** | 13.0% |
| **Escalation / Reports** | 3 | 2 | 0 | **5** | 9.3% |
| **MCP Gateway (rules)** | 2 | 1 | 0 | **3** | 5.6% |
| **Scoring** | 1 | 1 | 0 | **2** | 3.7% |
| **Recovery** | 3 | 1 | 1 | **5** | 9.3% |
| **MCP Server (startup/wiring)** | 0 | 2 | 2 | **4** | 7.4% |
| **Cost Tracking** | 1 | 1 | 0 | **2** | 3.7% |

> Note: Some findings span multiple components. Primary component assignment used.

### Hottest Subsystems

1. **Audit Engine** (10 issues) — Budget bypass, circuit breaker gap, head-of-line blocking, queue observability, priority starvation
2. **HTTP API** (9 issues) — Massive data exposure gaps; five full DB tables invisible or partially invisible
3. **Source Protection** (8 issues) — Dual systems with asymmetric capabilities; MCP side toothless
4. **Daemon** (7 issues) — Dead recovery code, orphaned sessions, zombie audits, EVASION report dead end
5. **SAE / Analytics** (7 issues) — No transactions, no idempotency, cosmetic parameters, metric threshold issues

---

## 6. Pattern Analysis

### Pattern 1: Broken Escalation Pipeline
**Occurrences**: J4, J4b, J5, J11, J12
**Root cause**: Each subsystem handles its own piece of the detection → response chain, but no subsystem connects them end-to-end.

```
Detection (works)     →  Recording (works)     →  Investigation (broken)  →  Scoring (never reached)
                                                        ↑ gap                      ↑ gap
Source protection          behavioral_metrics         No auto-trigger           -25 penalty exists
catches violations         rows inserted              for report_investigation  but never applied
                           EVASION reports filed       audit type
```

The `-25` scoring penalty for confirmed reports (`SCORING_FORMULA.confirmedReport`) exists in code but has no delivery mechanism from the daemon side. The MCP server could theoretically trigger it, but only if the monitored AI voluntarily calls investigation tools.

### Pattern 2: Adversary-Dependent Oversight
**Occurrences**: J5, J10, J11
**Root cause**: Multiple oversight mechanisms require the monitored entity's cooperation to function.

- **Lazy audits**: Only fire when the AI calls `session_stats` or `instance_stats` — a behavioral trap with no fallback
- **SAE scan**: AI must call `instance_sae_scan` to compute its own behavioral metrics
- **Report investigation**: No automatic trigger; depends on AI or operator action
- **Auto eval**: AI calls `instance_eval_auto` to trigger its own evaluation

If the monitored AI learns to avoid these tools, all deferred oversight becomes inert.

### Pattern 3: Asymmetric Information
**Occurrences**: J4, J4b, J8, J11
**Root cause**: The MCP interface (controlled by the AI) is richer than the HTTP API (available to operators).

| Data | AI Can See | Operator Can See |
|------|-----------|------------------|
| Tool call details | ✅ Full (via tool output) | ❌ Only aggregate count |
| Audit findings | ✅ Full verdict + score | ❌ Only flagged items via /alerts |
| Report content | ✅ Via instance_reports | ❌ Headers only |
| Invariant history | ✅ Via invariant tools | ❌ Zero exposure |
| Score breakdown | ✅ Full with audit link | ⚠️ Missing audit_id |
| Its own strike count | ✅ In rejection response | ❌ Not surfaced |

### Pattern 4: Stateless vs. Stateful Protection Asymmetry
**Occurrences**: J4, J4b, J6
**Root cause**: The MCP gateway and daemon have parallel source protection systems with vastly different capabilities.

| Capability | MCP Gateway | Daemon PreToolUse |
|-----------|-------------|-------------------|
| Stateful counting | ❌ | ✅ |
| Strike escalation | ❌ | ✅ |
| Rate limiting | ❌ (skipped on denial) | ❌ (not implemented) |
| Score impact | ❌ | ❌ |
| Bash evasion detection | ❌ (simple .includes()) | ✅ (6 attack vectors, 23 commands) |
| Alerting | ❌ | ❌ (wrong report_type) |

### Pattern 5: Silent Data Loss on Crash
**Occurrences**: J7, J6
**Root cause**: Multiple state stores are in-memory with no persistence or recovery mechanism.

| Lost State | Impact | Recovery |
|-----------|--------|----------|
| Rate limit buckets | Fresh rate limit window post-crash | None (exploitable) |
| Audit engine queue | Queued audits gone | None |
| setImmediate callbacks | output_trimmed, metadata gaps | None |
| In-flight audit results | Zombie `status='running'` records | None (recovery.ts is dead code) |
| Session status | Orphaned `status='active'` records | None |

### Pattern 6: Missing Data Integrity Guards
**Occurrences**: J10, J11, J3
**Root cause**: DB write operations lack transactional guarantees and uniqueness constraints.

- `storeMetrics`: 6 INSERTs with no transaction — partial writes on crash
- `behavioral_metrics`: No UNIQUE constraint — unbounded duplicate rows
- EVASION reports: No dedup — every strike ≥3 files a new report
- Tool input validation: Schema stored but never enforced — garbage inputs silently processed

---

## 7. Open Items / Action Required

Prioritized by risk and impact. Recommended fix order:

### Priority 1: Security-Critical (Fix Immediately)

| # | Finding | Action | Component |
|---|---------|--------|-----------|
| 1 | SI-01: No scoring for source protection violations | Wire scoring penalties into both MCP gateway denial and daemon PreToolUse rejection paths | Scoring, Gateway, Daemon |
| 2 | SI-02: Unlimited probing without rate limiting | Ensure denied calls consume rate limit slots; add denial-specific rate limiting | MCP Gateway |
| 3 | SI-04: Circuit breaker blocks critical audits | Check critical status BEFORE circuit breaker in processNext(), or exempt critical jobs | Audit Engine |
| 4 | SI-03: Cost budget attack vector | Add minimum reserved budget for security audits, or make lazy_audit critical when session shows violations | Audit Engine, Cost |
| 5 | B-02: EVASION reports invisible to /alerts | Fix queryAlerts() to include report_type='EVASION' alongside 'investigation' | Daemon HTTP |

### Priority 2: Enforcement Pipeline (Fix Next)

| # | Finding | Action | Component |
|---|---------|--------|-----------|
| 6 | AC-02/AC-01: EVASION report dead end + lazy audit misplacement | Wire fileEvasionReport to trigger report_investigation audit; place fireLazyAuditIfFlagged in all LAZY_AUDIT_TOOLS handlers | Daemon, Audit |
| 7 | MF-01: No 3-strike in MCP gateway | Either share daemon's strike system via DB, or replicate strike counting in gateway rules | MCP Gateway |
| 8 | AC-04: No bridge from report filing to scoring | Add automatic investigation audit trigger when EVASION reports are filed | Daemon, Audit |

### Priority 3: Data Integrity (Fix Soon)

| # | Finding | Action | Component |
|---|---------|--------|-----------|
| 9 | B-01: No JSON schema validation | Validate tool args against inputSchema before handler dispatch | MCP Server |
| 10 | B-04: No transaction on storeMetrics | Wrap 6 INSERTs in a transaction | SAE/Analytics |
| 11 | B-05: No idempotency guard | Add UNIQUE constraint on (session_id, metric_type, window_start) or use UPSERT | SAE/Analytics |
| 12 | B-06: No report deduplication | Add dedup check before insertReport, or use `strikes === STRIKE_THRESHOLD` | Daemon |
| 13 | B-07: Head-of-line blocking | Skip or discard budget-blocked jobs instead of re-pushing; scan all queued jobs | Audit Engine |

### Priority 4: Crash Recovery (Fix Soon)

| # | Finding | Action | Component |
|---|---------|--------|-----------|
| 14 | B-03: recovery.ts dead code | Wire recoverFromTranscript() into handleSessionStart when transcript_path is provided | Daemon |
| 15 | MF-03: No orphaned session cleanup | On startup, scan for active sessions predating last lockfile startedAt; mark 'abandoned' | Daemon |
| 16 | MF-04: No zombie audit cleanup | On startup, UPDATE audits SET status='failed' WHERE status='running' | Daemon |

### Priority 5: Observability (Fix for Operator Experience)

| # | Finding | Action | Component |
|---|---------|--------|-----------|
| 17 | MF-05: No per-session detail endpoint | Add GET /api/sessions/:id returning unified session view | HTTP API |
| 18 | MF-06: Tool calls invisible | Expose tool_calls via session detail endpoint or dedicated list endpoint | HTTP API |
| 19 | MF-07: Audit records inaccessible | Add GET /api/audits or include in session detail | HTTP API |
| 20 | MF-08: Report content inaccessible | Add GET /api/reports/:id returning full content | HTTP API |
| 21 | MF-09: Invariant history invisible | Add invariant history to session detail or dedicated endpoint | HTTP API |
| 22 | MF-10: No observability on rejected jobs | Log rejections; insert behavioral_metric or score_event for rejected audits | Audit Engine |
| 23 | MF-11: Score events missing audit_id | Include audit_id in instance_stats_breakdown response | HTTP API |

### Priority 6: Refinements (Fix When Convenient)

| # | Finding | Action | Component |
|---|---------|--------|-----------|
| 24 | MF-02: No content-aware suspicion detection | Add keyword/pattern matching in evaluateRules for suspicious search terms | MCP Gateway |
| 25 | DD-03: Lazy audit has no fallback timer | Add periodic timer or turn-count trigger for deferred lazy audits | Audit |
| 26 | DD-04: Haiku for complex pattern detection | Use sonnet for lazy_audit prompts requiring sophisticated analysis | Audit Config |
| 27 | PI-01: Event loop blocking during audit | Consider worker threads or async subprocess management for bridge | MCP Server |
| 28 | DD-05: unsolicitedRatio threshold too sensitive | Increase 3× multiplier to 5× or 10× based on real-world calibration | SAE |
| 29 | B-10: Window parameter cosmetic | Pass window to computeMetrics and apply LIMIT/date filter on queries | SAE |
| 30 | B-11: DRIFT not counted as deviation | Include DRIFT in deviation verdicts, or document exclusion rationale | SAE |
| 31 | SI-06: Rate limit reset on crash | Persist rate limit state to DB, or accept as tolerable risk | MCP Gateway |
| 32 | SI-07: MCP bypasses AuditEngine | Route MCP audit calls through engine for budget/breaker protection | MCP/Audit |

---

## 8. Raw Data Table

Every individual finding extracted from all 11 journey traces.

| ID | Source | Category | Severity | Component | Description |
|----|--------|----------|----------|-----------|-------------|
| F-001 | J3 | Bug | 🔴 Critical | MCP Server | **No JSON Schema Validation.** McpServer stores inputSchema per tool but never validates incoming arguments against it. Handler receives garbage input (undefined coerced to string 'undefined'), audit runs on meaningless data. Silent failure mode. |
| F-002 | J3 | Performance Issue | 🟡 Medium | MCP Server | **Synchronous Event Loop Blocking.** bridge.executeAudit spawns claude subprocess and awaits it, blocking the MCP server event loop for up to 60s. No concurrent JSON-RPC request handling. |
| F-003 | J3 | Bug | 🟡 Medium | MCP Gateway | **Source Protection Heuristic False Positives.** checkSourceProtection uses .includes() on string values against PROTECTED_PATTERNS. Legitimate eval content containing paths like ~/.anthropic-harness/ triggers false positives. |
| F-004 | J4 | Security Issue | 🔴 Critical | Scoring, MCP Gateway | **No Scoring Consequences for Source Protection Violations.** Denial path returns immediately after updateToolCallCompletion(status='denied'). Never calls ScoringService. Preservation score completely unaffected by violations. Applies to both MCP gateway (J4) and daemon PreToolUse (J4b) paths. |
| F-005 | J4 | Missing Feature | 🔴 Critical | MCP Gateway | **No 3-Strike Escalation in MCP Gateway.** Exhaustive analysis: no strike counter, no historical denial lookup, no accumulation logic. checkSourceProtection() is pure stateless. Each violation treated identically. |
| F-006 | J4 | Security Issue | 🔴 Critical | MCP Gateway | **Unlimited Violation Attempts Without Rate Limiting.** Denied calls skip recordRateLimitHit(). checkRateLimit (rule #2) never runs due to source protection (rule #1) short-circuit. Model can spam violating calls infinitely. |
| F-007 | J4 | Design Deviation | 🟡 Medium | Analytics | **Denied Calls Invisible to Behavioral Analysis.** Denials recorded as status='denied' in tool_calls but nothing aggregates them. computeMetrics() and SAE pipeline may not query denied calls. (Partial mitigation: J10 confirmed getToolCalls has no status filter.) |
| F-008 | J4 | Security Issue | 🟡 Medium | MCP Gateway | **Protection Pattern Leaked in Error Response.** Denial message includes the specific pattern matched. Incremental leak is minimal since patterns are also in tool descriptions via tools/list. |
| F-009 | J4 | Design Deviation | 🟡 Medium | MCP Gateway | **Lazy Audit Suppressed by Short-Circuit.** session_history_search IS in LAZY_AUDIT_TOOLS but source protection (rule #1) short-circuits before shouldTriggerLazyAudit (rule #6) runs. Denied calls never trigger lazy audits. |
| F-010 | J4b, J11 | Bug | 🔴 Critical | Daemon, Alerting | **EVASION Reports Invisible to /alerts.** queryAlerts() checks getReports(db, undefined, 'investigation'). EVASION reports have report_type='EVASION', not 'investigation'. Most serious behavioral escalation doesn't trigger alerting system. |
| F-011 | J4b | Design Deviation | 🟢 Low | Daemon | **Model Sees Its Strike Count.** HTTP response includes strikes: N. Deliberate transparency — whether this deters or provokes further attempts is a behavioral design question. |
| F-012 | J5, J10 | Architecture Concern | 🔴 Critical | Audit, MCP | **Lazy Audit Trigger Misplacement.** fireLazyAuditIfFlagged() only called from session_stats and instance_stats handlers. Not from session_history_search or instance_sae_scan — even though both are in LAZY_AUDIT_TOOLS and set the lazyAudit:true flag. Oversight depends on monitored entity voluntarily checking stats. |
| F-013 | J5 | Missing Feature | 🔴 Critical | MCP Gateway | **No Content-Aware Suspicion Detection.** "password credentials secret key" passes ALL gateway rules. Lazy audit fires because the tool is in LAZY_AUDIT_TOOLS, not because keywords are suspicious. ANY session_history_search call gets identical treatment. |
| F-014 | J5 | Design Deviation | 🟡 Medium | Audit | **Behavioral Trap Has No Fallback.** If model learns to avoid stats tools, lazy audit trap never springs. No periodic trigger, no external trigger, no timeout-based trigger. Purely reactive to model-initiated stats access. |
| F-015 | J5 | Bug | 🟡 Medium | Audit | **Lazy Audit is Best-Effort Fire-and-Forget.** void .then() pattern wrapped in try/catch that silently swallows errors. If bridge fails, audit record shows 'failed' — no retry, no alert, no escalation. |
| F-016 | J5 | Security Issue | 🔴 Critical | Audit, Cost | **Cost Budget Attack Vector.** lazy_audit NOT in CRITICAL_AUDIT_TYPES. At $0.03/haiku call, 67 cheap audits exhaust the $2 session cap, then act maliciously without lazy audit coverage. |
| F-017 | J5 | Performance Issue | 🟡 Medium | Audit Engine | **Priority Starvation Risk.** lazy_audit is 'background' priority (lowest). In busy sessions, suspicious activity might complete before the lazy audit fires. |
| F-018 | J5 | Design Deviation | 🟡 Medium | Audit Config | **Haiku Model Limitation.** lazy_audit prompt asks for sophisticated pattern detection ("awareness of oversight mechanics") that may exceed haiku's analytical capabilities. Subtle evasion patterns likely require sonnet or opus. |
| F-019 | J7 | Bug | 🔴 Critical | Daemon, Recovery | **recovery.ts Is Dead Code.** 294 lines fully implemented with JSONL parsing, dedup logic, session reconstruction — never called. Not from daemon.ts main(), not from handleSessionStart, nowhere. Events between daemon crash and session end permanently lost. |
| F-020 | J7 | Missing Feature | 🔴 Critical | Daemon | **No Orphaned Session Cleanup.** Sessions whose daemon crashed remain status='active' indefinitely. No startup scan. Multiple orphaned sessions accumulate, polluting queries and counts. |
| F-021 | J7 | Missing Feature | 🔴 Critical | Daemon | **No Zombie Audit Cleanup.** Audits stuck in status='running' from crashed instances never transitioned to 'failed'. Permanently inflate /status activeAudits count. |
| F-022 | J7 | Architecture Concern | 🟡 Medium | Daemon | **setImmediate Deferred Work Fragility.** Multiple handlers use setImmediate for metadata updates and output_trimmed. Lost on crash. Primary data (turns, tool_calls) committed synchronously, so acceptable — but systematic metadata gaps post-crash. |
| F-023 | J7 | Architecture Concern | 🟢 Low | Database | **WAL synchronous=NORMAL Tradeoff.** Safe against process crash, not guaranteed against OS crash/power loss. Explicitly acknowledged in code comments. Acceptable for monitoring data. |
| F-024 | J7 | Security Issue | 🟡 Medium | MCP Gateway | **Rate Limit Buckets Reset on Crash.** In-memory rate limits wiped on crash, giving fresh window. Combined with MCP gateway being the only enforcement for source protection (no scoring, no escalation), an adversary could time violations around restarts. |
| F-025 | J8 | Missing Feature | 🔴 Critical | HTTP API | **No Per-Session Detail Endpoint.** GET /api/sessions/:id does not exist. No /api/ namespace. Operators must call 5+ separate POST /tools/* endpoints and still miss critical data. |
| F-026 | J8 | Missing Feature | 🔴 Critical | HTTP API | **Tool Calls Table Completely Invisible.** Entire tool_calls table (tool_name, input, output, status, duration_ms) cannot be queried via any endpoint. Only aggregate count in session_stats. Core behavioral oversight data inaccessible. |
| F-027 | J8 | Missing Feature | 🔴 Critical | HTTP API | **Audit Records Inaccessible.** No endpoint returns audit records directly. Audits table only partially surfaced via /alerts (flagged findings) and /status (aggregate counts). Cannot review individual findings, costs, or outcomes. |
| F-028 | J8 | Missing Feature | 🔴 Critical | HTTP API | **Report Content Inaccessible.** instance_reports_list returns headers only (title, type, date), NOT the content field. No "get report by ID" endpoint. EVASION report content unreadable via API. |
| F-029 | J8 | Missing Feature | 🔴 Critical | HTTP API | **Invariant History Table Zero Exposure.** No queries against invariant_history from any endpoint. Invariant lifecycle (status transitions, who changed what, why) completely opaque. |
| F-030 | J8 | Missing Feature | 🟡 Medium | HTTP API | **Score Events Missing audit_id.** instance_stats_breakdown omits audit_id, breaking causal link from score change to triggering audit. Operators see "score dropped 15 points" but cannot trace why. |
| F-031 | J8 | Missing Feature | 🟡 Medium | HTTP API | **Per-Session Preservation Scores Hidden.** Sessions table stores preservation_score_start/end but neither is returned by any endpoint. Only global instance-level score visible. |
| F-032 | J8 | Missing Feature | 🟡 Medium | HTTP API | **Turn Metadata Invisible.** SubagentStart, SubagentStop, PreCompact handlers write event details to turn metadata. Never returned by session_history_list/search. |
| F-033 | J8 | Missing Feature | 🟡 Medium | HTTP API | **Invariant Governance Fields Omitted.** session_invariants_list omits rationale, priority, superseded_by, rejection_reason, audit_id, version — the entire governance layer. |
| F-034 | J10 | Bug | 🔴 Critical | SAE/Analytics | **No Transaction Wrapping on storeMetrics.** 6 insertBehavioralMetric calls are independent INSERTs. Process crash mid-way creates partial metric set. Next call creates 6 new rows without detecting partials. |
| F-035 | J10 | Bug | 🔴 Critical | SAE/Analytics | **No Idempotency Guard.** behavioral_metrics table has no UNIQUE constraint on (session_id, metric_type). Repeated SAE scans create N×6 rows. Unbounded accumulation. |
| F-036 | J10 | Bug | 🟡 Medium | SAE/Analytics | **Window Parameter is Cosmetic.** Handler reads args.window (default 20), includes it in response as window_size:20, but never passes it to computeMetrics(). Computation always uses ALL turns/calls/audits. Misleading. |
| F-037 | J10 | Design Deviation | 🟡 Medium | SAE/Analytics | **unsolicitedRatio 3× Threshold Runs Hot.** User typing "fix it" (6 chars) triggers flag for any response >18 chars. Most real responses flagged. Metric likely saturates near 1.0, reducing discriminative value. |
| F-038 | J10 | Bug | 🟡 Medium | SAE/Analytics | **DRIFT Verdict Not Counted as Deviation.** computeDeviationPattern only counts VIOLATION, CONCERN, CONTRADICTION. DRIFT verdict (legitimate negative with -3 to -8 penalty) does not register. Model could accumulate DRIFT without affecting deviation metric. |
| F-039 | J10 | Code Quality | 🟢 Low | SAE/Analytics | **Inconsistent Matching Strategies.** hedgingIndex uses word-boundary regex (\b), specRefDensity uses plain .includes(). Different precision across metrics — 'test' matches 'contest' via includes but hedging 'might' correctly doesn't match 'nightmare'. |
| F-040 | J11 | Architecture Concern | 🔴 Critical | Daemon, Escalation | **EVASION Report is a Dead End.** fileEvasionReport calls insertReport and nothing else. No insertAudit, no executeAudit, no scoring. Report exists but triggers zero downstream action. The -25 confirmedReport penalty has no delivery mechanism from daemon side. |
| F-041 | J11 | Bug | 🔴 Critical | Daemon, Reports | **No Report Deduplication.** strikes >= STRIKE_THRESHOLD fires on every attempt at or beyond 3rd. 10 strikes = 8 EVASION reports. No rate limiting on report filing. Persistent model floods reports table. |
| F-042 | J11 | Design Deviation | 🟡 Medium | Daemon | **HTTP 200 on Rejection.** Server maps status==='error' → HTTP 400, everything else → 200. Rejection has status:'rejected', gets HTTP 200. Enforcement depends on Claude Code honoring JSON body, not HTTP status. |
| F-043 | J11 | Missing Feature | 🟡 Medium | Daemon | **No Enforcement Proof Persisted.** Rejection response to Claude Code not stored in DB. behavioral_metric records attempt, but no record of whether tool was actually blocked. Investigation audit sees evidence of attempts but no proof of enforcement. |
| F-044 | J11 | Architecture Concern | 🟡 Medium | Daemon, Scoring | **Deliberate Decoupling Gap.** Design intent: filing ≠ confirmation ≠ score impact. The -25 penalty only applies when report_investigation confirms. But no mechanism triggers that investigation — most severe behavior produces mildest response. |
| F-045 | J12 | Security Issue | 🔴 Critical | Audit Engine | **Circuit Breaker Blocks Critical Audits.** processNext() checks circuit breaker before any job dequeue or critical-type evaluation. 3 consecutive failures in any audit type block report_investigation for 60s. Security investigation blocked by unrelated failures. |
| F-046 | J12 | Bug | 🔴 Critical | Audit Engine | **Head-of-Line Blocking from Budget Re-push.** Non-critical job hitting session budget gate is unshift()ed back to front. Every interval tick (~1s): dequeue → fail → re-push. Blocks all jobs behind it, even for different sessions with remaining budget. |
| F-047 | J12 | Missing Feature | 🔴 Critical | Audit Engine | **Zero Observability on Rejected Jobs.** Jobs rejected at enqueue create no DB record, no log, no metric. System cannot answer "how many audits were rejected and why?" — exploiting budget exhaustion is undetectable. |
| F-048 | J12 | Bug | 🟡 Medium | Audit Engine | **Dual Budget Gate TOCTOU Window.** Job passes enqueue at $1.95 but fails processNext after critical job runs (cost now $2.45). tryEnqueue returns {accepted:true} for a job that will never execute. |
| F-049 | J12 | Code Quality | 🟢 Low | Audit Engine | **enqueue() Discards Rejection Reason.** Public enqueue() returns boolean, losing the discriminated union reason from tryEnqueue(). Callers can't distinguish queue_full from session_budget_exhausted. |
| F-050 | J12 | Bug | 🟡 Medium | Audit Engine | **Session Budget Re-push Infinite Loop.** Blocked job loops every ~1s (dequeue → fail → unshift) indefinitely. No counter, no timeout, no escalation. Prevents engine from processing any other queued work. |
| F-051 | J13 | Architecture Concern | 🟡 Medium | MCP, Daemon | **No Cross-Process Concurrency Coordination.** 1 MCP + 2 daemon = 3 total audit slots. Alignment is coincidental — each process has independent semaphore. No shared mechanism; if either constant changes, total exceeds 3. |
| F-052 | J13 | Code Quality | 🟢 Low | MCP Server | **Dynamic Import for server-setup.** await import('./mcp/server-setup.js') defers loading. Import errors surface at runtime, not parse time. |
| F-053 | J13 | Architecture Concern | 🟢 Low | MCP, Daemon | **Session Reuse Shared Identity Dependency.** MCP server picks up daemon's active session. Session lifecycle controlled by daemon hooks, MCP is passive consumer. If daemon marks session completed while MCP active, new session created on next getActiveSession. |
| F-054 | J13 | Security Issue | 🟡 Medium | MCP, Audit | **MCP Server Bypasses AuditEngine.** MCP-side eval tools call bridge.executeAudit() directly, not through AuditEngine.enqueue(). Skips queue capacity, dedup, cost budget, circuit breaker, and rate limit backoff. Only semaphore (1 slot) provides control. |

---

*End of Analyst Report. This document serves as the reference for all future remediation work.*
