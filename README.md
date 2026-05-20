# pi-fubar

Automated code review and fix loop for the [pi](https://github.com/earendil-works/pi-mono) coding agent.

```
🔍 Find → 🤖 Update → 🔨 Build → 📊 Analyze → 🔄 Repeat
```

## Install

```bash
pi install npm:@jecruz/pi-fubar
```

After install, create the bundled fixer subagent (required for parallel fixes):

```bash
pi agent create fixer --from @jecruz/pi-fubar
```

## Usage

```
/fubar src/                    # review a directory
/fubar --diff                 # review uncommitted changes
/fubar --pr                   # review current PR diff
/fubar:status                 # show loop progress
/fubar:cancel                 # stop the loop
/fubar:checkpoint             # force human sign-off
```

## Pipeline

| Stage | Icon | What happens |
|---|---|---|
| **Find** | 🔍 | Scans for linter violations, type errors, security issues, test failures, code smells |
| **Update** | 🤖 | Fixes issues by severity (BLOCKER > WARNING > INFO), with parallel subagent delegation |
| **Build** | 🔨 | Runs build, type-check, lint, and test suite to verify fixes |
| **Analyze** | 📊 | Decides next step: repeat loop, checkpoint for human review, or exit |

## Exit States

| State | Meaning |
|---|---|
| `CLEAN` | All issues resolved |
| `HUMAN_BLOCKED` | User stopped the loop |
| `BUDGET_EXHAUSTED` | Max iterations reached |
| `BUILD_FAILED` | Build broken, needs human fix |
| `NO_PROGRESS` | No improvements in last iteration |

## Severity Triage

- **BLOCKER** 🔴 — Fix immediately (build failures, security vulns)
- **WARNING** 🟡 — Fix after blockers (code smells, style violations)
- **INFO** 🔵 — Fix opportunistically (minor suggestions)

## Subagent Orchestration

During the Update phase, fubar launches the `fixer` subagent via `fubar_launch_subagent` to fix multiple issues in parallel. Each subagent gets a scoped fix task with guardrails: no architectural changes, no migrations, minimal targeted edits.

**Prerequisite**: the `fixer` subagent must be created after install (see Install section above). Without it, `fubar_launch_subagent` will prompt you to create it before continuing.

## Checkpoints

Every N iterations (default: 2), fubar pauses for human review. You can inspect progress, approve the direction, or cancel. Use `/fubar:checkpoint` to force one at any time.

## Commands

| Command | Description |
|---|---|
| `/fubar [targets...]` | Start review loop on files/directories |
| `/fubar:status` | Show loop progress, iteration, remaining issues |
| `/fubar:cancel` | Stop the loop |
| `/fubar:checkpoint` | Force a human review checkpoint |

## State Persistence

FUBAR state persists in session branch entries. Survives context compaction. Restored on session restart.

## License

MIT
