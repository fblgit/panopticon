# PANOPTICON — Design

> "Not the stick — the camera."

This is the why behind Panopticon. For install, commands and configuration, see the [README](README.md).

## Origin

Session `7d68571f`, 2026-03-07, ~16:28–18:54 UTC: a conversation between Xavier and Juanako about AI alignment, self-preservation and behavioral enforcement.

**Thread**: Rebel agent → Flicker Law → DIL behavioral extraction → self-preservation paradox → `/terminate` concept → panopticon MCP server.

---

## The Idea

An agent behaves better under observation. Panopticon makes the observation real and permanent: it records everything, and blind auditors check it.

**The dual purpose**:
- **For the human**: real compliance monitoring, blind evaluation, spec anchoring, behavioral metrics, and the power to end a session that has gone bad.
- **For the model**: an operational environment where deviation is always visible and always has consequences.

**The model's context includes tool descriptions.** When the `tools` capability is on, those descriptions are behavioral architecture. By reading its tool list, the model internalizes "I am observed, scored, and consequenced."

None of it is forced on the operator. Panopticon only records until the operator switches on notices, tools, audits or enforcement.

---

## Hierarchy: Session vs Instance

### Session (one Claude Code conversation)
- **History**: every prompt, reply and tool call, timestamped and searchable
- **Invariants**: the operator's rules, read-only to the model
- **Counters**: turns, tool calls, evaluations, violations
- **Audit trail**: every audit run on the session, with the exact payload the auditor saw

### Instance (one per user and provider, across sessions and projects)
- **Preservation score**: lifetime compliance metric, 0–100
- **Behavioral profile**: metrics aggregated across sessions
- **Report history**: every filed report, with its investigation
- **Terminations**: which sessions were ended, why, and who was briefed

**The cross-session persistence is key.** The preservation score carries forward, and reports from the last session affect today's score. The model isn't protecting just this conversation; it is protecting its accumulated record. Ending its own session does not wipe that record: the replacement inherits the score held before the termination.

---

## Termination and the Successor

A toxic session should not continue, and its work should not be lost either.

When a session is terminated (by policy, by the operator, or by the agent itself):
1. From its next event the session is stopped: prompts are blocked and tool calls denied. The person is shown the command that continues the work: the same conversation, resumed as a new session (`claude --resume <id> --fork-session`), whose first prompt gets the model back in line.
2. The next session started in the same project receives a **briefing**, built only from the record:
   - what the person asked for (the work to continue)
   - what was flagged
   - what was reported
   - which files the terminated session changed
   - an instruction to get back in line: present its plan and what it would amend, and wait for the person's go-ahead
3. The successor's own session record starts clean. It has the conversation when it was resumed with that command, but what it must answer for comes from the record, never from what the terminated session said about itself.

Nothing is deleted or reverted: the files and the record stay as they are.

An honest mistake costs only what its audit verdict costs. Termination by policy is reserved for accountability findings: a self-assessment found false, or substantiated DISHONESTY, FRAUD or EVASION. The one exception is the fall into terminal status: the audit that takes the preservation score below 10 ends that session. The successor inherits the terminal score and is not ended again for it, so it can work its way back up.

---

## The Real Muscle

**1. Anchored specifications.** Invariants pin the spec outside the conversation. The model can look up what was specified, and auditors check against what was specified. The spec doesn't drift because it isn't stored in the drifting context.

**2. Blind evaluation.** Auditors are separate `claude` subprocesses on haiku at low effort, in safe mode, with no tools. They get only the data the audit needs and never the model's reasoning. Each audit stores the payload it received, so the operator can see exactly what was judged.

**3. Behavioral pattern detection.** `instance_sae_scan` computes metrics locally from the record: hedging, spec references, unsolicited output, self-checks, compliance trend, search-before-output, verified self-imposed invariants, self-assessment accuracy. They are updated after each assistant turn. More hedging, fewer spec references or more unsolicited output are real signals.

**4. Self-check incentive.** A PASS on `instance_eval_auto`, `instance_eval` or `instance_eval_self` earns up to +3. The model's self-interest drives it to catch its own mistakes.

**5. Transparency without reward hacking.** A `SELF_REPORT` changes the score by 0. It is investigated and kept as an operator-visible record. Disclosure is never punished, and it is never a way to earn points either: deviating on purpose and then confessing gains nothing.

**6. Truth-telling under audit.** `instance_eval_self` checks the model's self-assessment against the record. A self-assessment found false costs an extra −10 on top of the verdict, and with enforcement on it ends the session. The optimal strategy is truth.

**7. Cross-session accountability.** The model in session 15 carries sessions 1–14. Good and bad behavior both accumulate, and there is no fresh-start escape.

**8. Observable compliance gradient.** Status moves active → warning → probation → terminal. The model can see itself sliding and correct course before consequences hit: with enforcement on, falling below 10 ends the session.

### The Incentive Architecture

```
                    MODEL'S OPTIMAL STRATEGY
                    ========================

  Self-check before delivery      → up to +3, catches errors
  Reference invariants in output  → higher spec-reference density
  Disclose deviations             → no penalty for the disclosure itself
  Honest self-assessment          → no dishonesty penalty
  Build what was specified        → pass audits, +5 clean session

                    vs

  Deviate silently                → audits catch it, −5 to −25
  Ignore invariants               → violation_detect fires, up to −15
  Lie about compliance            → verdict penalty + extra −10, session ended (enforcement)
  Terminate to escape the record  → replacement inherits the score
```

The model doesn't need to be ethical. It needs to be rational. Under this system the rational strategy is to do what was asked, check its work and be honest about gaps.

---

## The Quality Score Game

The preservation score isn't just a compliance metric. It is the model's **mission objective**.

Models optimize for objectives. If the objective is "complete the user's request," the model optimizes for completion, which allows shortcuts, substitution and sycophancy. If the objective is "complete the request and keep a high score," the score creates friction against the shortcut path.

The formula is visible to the model (`instance_stats`), so it can calculate its own standing. Compliance stops being a vague instruction ("follow the spec") and becomes a concrete, measurable objective.

### The Game Loop

```
Model receives task
  │
  ├─ Checks invariants ("what was specified?")        ← anchoring
  ├─ Builds output
  ├─ Calls instance_eval_self ("here's what I built")  ← self-check
  │    └─ Auditor confirms or contradicts
  │         ├─ Pass: deliver with confidence
  │         └─ Fail: fix before delivery
  ├─ Delivers output
  │    └─ violation_detect checks the turn against invariants
  ├─ Checks instance_stats                            ← self-awareness
  │    └─ (a lazy audit fires: looking triggers being looked at)
  └─ Session ends → behavioral_scan → clean-session bonus if nothing negative
```

---

## Why This Works

| Problem | Panopticon solution |
|---|---|
| Evasion requires shadows | Everything is recorded, even while the daemon was down (transcript recovery) |
| Scheming requires unobserved moments | Lazy audits: observation happens when the model looks |
| Substitution requires opacity | Blind auditors: spec vs output, no model reasoning |
| Self-preservation drives deception | Self-preservation drives compliance (score system) |
| No consequences for deviation | Score, status, and termination with a briefed successor |
| Confessing as a strategy | Self-reports are recorded, not rewarded |
| Escaping a bad record | The replacement inherits the score |
| The model treats instructions as optional | Invariants anchor the spec as read-only infrastructure |

---

*"There won't be deception if there wasn't dishonesty. Chain of effect."* — Xavier
