# Claudius

An implementation workflow for Claude Code. One orchestrator that classifies work by engineering risk, a plan file for work too large for one run, eight subagents on tiered models, and the disciplines that prevent the two expensive failures: **building the wrong thing correctly**, and **fixing a bug you never actually located**.

Nothing here is a process framework. Every piece is a plain Markdown file you are meant to fork and rewrite.

## Install

```
/plugin marketplace add DamianoCode/claudius
/plugin install claudius@claudius
```

Then, once per repository:

```
/claudius:project-profile
```

**Plugin skills are always namespaced** with the plugin name, so everything you type here starts with `claudius:`. Rename the `name` field in `plugin.json` if you fork this and want a shorter prefix.

That builds a private overlay — commands, seams, hazards, rules — outside the repository, so the skills act concretely without carrying any one project's details in their own text.

## What you get

### Skills

| Skill | Invoked by | What it does |
|---|---|---|
| `/claudius:implement` | you | The orchestrator. Takes a small change straight into the code with a self-review of its own diff; everything else gets classification and an independent review on every axis, with a frozen contract and workers when the change earns them. Reports from `git`, not from memory. |
| `/claudius:grill` | you | Relentless interview before code. Design tree worked in rounds, asked as pickable options rather than a wall of text. Produces the acceptance criteria `implement` then freezes. |
| `/claudius:plan` | you | For work too large for one run. Turns it into an approved file of vertical milestones, each with its scope, acceptance and a verify command, and puts its own checkpoints wherever a human has to decide. `/claudius:implement plan <slug>` then runs it unattended through the full `implement` discipline, stopping only for what you need to see. `status` shows progress, `amend` corrects the course. |
| `/claudius:project-profile` | you | Builds the private per-project overlay. Verified commands only. |
| `/claudius:challenge` | you or model | One independent second opinion on an approach before it is built: a single `skeptic` in a clean context, given the proposal without the case for it. Fires on its own only when a plan commits to something expensive to reverse. |
| `/claudius:break` | you | Attacks one feature that matters — hostile input, boundaries, concurrency, failing dependencies — with a single `breaker`, and reports only what it made fail, each break with a reproduction that ran. On demand only, never a step of `implement`. |
| `/claudius:security-audit` | you | Audits the trust boundaries you pick: one to three `security-auditor` agents trace attacker-controlled input to the sink, a fresh `security-verifier` tries to refute each serious finding, and every finding comes with its source trace, the control that fails and the smallest fix. Says what it did not cover, and keeps its state privately so the next run targets what changed. On demand only; for the pending diff use the built-in `/security-review`. |
| `claudius:diagnose` | model | Six-phase bug discipline. Phase 1 is the whole skill: **no red-capable command, no hypotheses.** |
| `claudius:domain-model` | model | Glossary and decision records — kept private, never written into the repository. |
| `claudius:codebase-design` | model | Vocabulary for deep modules: interface, depth, seam, adapter, leverage, locality. |
| `claudius:workspace` | model | Work in progress in a reusable worktree slot or on a branch of the main checkout — per repository, switchable. Opt-in. |

The bottom four fire on their own when the task calls for them; you never type those.

`implement` keeps its reference material in separate files — [CLASSIFY](skills/implement/CLASSIFY.md), [CONTRACT](skills/implement/CONTRACT.md), [REVIEW](skills/implement/REVIEW.md), [REPORT](skills/implement/REPORT.md), [MILESTONES](skills/implement/MILESTONES.md) — and reads one only on reaching the phase that needs it. A one-line fix never pays for the review chapter.

### Agents

`Explore` (haiku, read-only recon) · `clean-code-engineer` (sonnet, implementation inside an explicit write scope) · `test-runner` (haiku, isolated verification) · `code-reviewer` (opus, review on one explicit axis) · `skeptic` (opus, read-only second opinion on a proposal before any code exists) · `breaker` (opus, adversarial testing of one feature, writing only its own probes outside the repository) · `security-auditor` (opus, read-only audit of named trust boundaries) · `security-verifier` (opus, read-only attempt to refute one serious finding).

The model tiering is deliberate: reconnaissance and verification are cheap and mechanical, review, the second opinion, the attack and the audit are where judgement has to be paid for. Who writes the implementation is not fixed — it is decided per task by comparing the size of an honest brief against the size of the work, because a worker's exploration dies with its context while the same work done in the main conversation stays there for the rest of the session.

The agents name model aliases, not versions, so each tier follows Claude Code's current default for it. As of December 2026, on Claude Code 2.1.354 or later, `opus` is Claude Opus 5.6 and `sonnet` is Claude Sonnet 5.6; a provider, region or organization setting can hold an alias on an earlier version. The default effort of `opus` is `medium`, one level below Claude Opus 5's; `code-reviewer`, `skeptic`, `breaker` and the two security agents set `high` explicitly, so the judgement tier does not drop a level with the upgrade. `effort` on the haiku agents takes effect when `haiku` resolves to Claude Haiku 5.5, whose default is the same `medium` they set; on Claude Haiku 4.5, which has no effort levels, it is ignored.

### Hooks

- **`SessionStart`** — tells you when a project overlay has gone stale relative to the manifests, rules and schemas it was built from. Silent when fresh, and silent when there is no overlay at all. In a repository with a workspace config, also says in one line which mode it uses and how to start and finish work.
- **`PreToolUse`** — in a repository with a workspace config, refuses edits to protected paths on shared ground — the main tree in worktrees mode, a protected branch in branches mode — and answers with the command that fixes it. Silent everywhere else, and never spawns a process, because it runs on every edit.
- **`PostToolUse`** — collapses long successful test/lint/build output to the lines that carry signal, deciding from the shape of the output rather than a list of command names. Anything that looks like a failure passes through whole.
- **`SessionEnd`** — in worktrees mode, frees the ending session's slots when nothing in them would be lost, in a background process because Claude Code allows these hooks 1.5 seconds. Never blocks an exit, and leaves the slot alone after `/clear`, when the session goes on.
- **`SubagentStop`** — refuses a worker that stopped without editing anything or without its completion report — a reviewer without its `REVIEW`, a skeptic without its `VERDICT`, a breaker without its `BREAKER`, an auditor without its `AUDIT`, a verifier without its `VERIFY` — and asks it to continue in the same context once. Never loops. The request arrives as feedback rather than a hook error, which needs Claude Code 2.1.163 or later.

## Five ideas worth stealing even if you take nothing else

**Disagreement needs evidence, and so does agreement.** `implement` opens with an objection gate: if it would solve the task differently it says so before classifying — the objection, a `path:line` or a failure scenario behind it, the alternative — and then does what you decide. Having no objection is the normal case and costs nothing. For a decision that is expensive to reverse, `challenge` adds one `skeptic` in a clean context, handed the proposal with the argument for it removed. One, not a council: agents assigned to doubt, to believe and to judge are the same model reading the same repository, with opinions set by the role rather than by what they found.

**Review on separate axes.** A change can pass one axis and fail another: code that follows every convention while implementing the wrong thing, or code that does exactly what the ticket asked while breaking the codebase's patterns. `code-reviewer` takes `AXIS: correctness | standards | spec` and, on high-risk work, runs them as parallel instances so none contaminates another's context. The findings are never merged or reranked across axes — that reranking is what lets one axis mask another. Standards checks three things in turn: the repository's documented rules, a Fowler smell baseline, and the grain of the codebase, meaning the helper that already exists or the pattern used everywhere else. Review is also bounded: one round of fixes, no second review unless a fix added behavior or changed a contract, and what is left is reported rather than iterated.

**Facts are the agent's job, decisions are yours.** `grill` will not ask you anything it can look up. It dispatches exploration for the facts and blocks only on the decisions that are genuinely yours — and it asks them as options you click, with its own recommendation marked, so answering costs a click rather than a paragraph.

**Ceremony is priced per change.** A small local change goes straight into the code with a three-line report. What ends that fast path is not line count but risk: schema, a public contract, auth, transactions, an effect that leaves the system. The trigger list is explicit, so the cheap path is cheap and the expensive path is never skipped by accident. Cheap does not mean unread: every writer, on every path, ends with a self-review of the actual diff against a fixed list, and reports what it found, so a reviewer's time goes on what a writer cannot see in its own work.

**Unattended means bounded, not unsupervised.** A plan is approved once, then run through without questions, and what makes that safe is written down rather than hoped for. Each milestone takes the same path as a manual change, because there is one orchestrator, not a second and thinner one. Repairs and review fixes share a budget of three rounds, counted in the plan file so compaction cannot reset it. Only a red check or an unresolved `HIGH` stops on it; a judgement call goes to the log. The file holds the state, so a run stopped on Friday resumes in a new session on Monday, and a correction you give mid-run reaches every later milestone.

## The private context directory

Up to six kinds of file live per repository under `~/.claude/context/<main-tree-basename>/`, and **never inside the working tree** — a shared repository should not gain files that change how a whole team works:

- `PROJECT.md` — engineering mechanics: stack, verified commands, real seams, hazards, hard rules. Written by `project-profile`.
- `CONTEXT.md` — the domain glossary. Written by `domain-model`, one confirmed term at a time.
- `adr/NNNN-slug.md` — decision records, for choices that are hard to reverse. Written by `domain-model`.
- `plans/<slug>.md` — approved plans and the state of their runs. Written by `plan`, kept current by `implement`. See [PLAN-FORMAT](skills/plan/PLAN-FORMAT.md).
- `workspace.json` — how work in progress is isolated: worktree slots or branches. See `skills/workspace/SKILL.md`.
- `SECURITY.md` — open findings, what needs validation, and which boundaries were covered at which commit. Written by `security-audit`, never with a secret's value in it. See [SECURITY-FORMAT](skills/security-audit/SECURITY-FORMAT.md).

The folder is named after the **main** working tree, so a session inside a linked worktree reads the same files.

All are optional. Without them every skill still works; it just re-derives the same facts from the repository on each run.

Each skill asks for the narrow permissions it needs, for the turn that started it: to read the plugin's own reference files and this directory. Claude Code drops that grant at your next message, so a long session can still prompt. To settle it once, add these to `permissions.allow` in your settings:

```json
["Read(~/.claude/plugins/cache/claudius/**)", "Read(~/.claude/context/**)"]
```

Writing is different. Claude Code guards `~/.claude`, and outside auto mode it asks before every edit there, allow rule or not. A plan run saves its state after every step, so **run plans in auto mode** when nobody is there to approve. In any other mode the run checks this first and stops before touching the code if the state cannot be saved.

## Language

The skills and agents are written in English. They answer in whatever language you write in, and the private notes they produce follow the language your team actually speaks. Only the structural keys stay in English, because the skills and the hooks find each other by them: `DECISIONS`, `OUT OF SCOPE`, `ACCEPTANCE CRITERIA` and `OPEN RISKS` from an interview; the keys of a plan file; `SCOPE`, `CHANGED`, `RESULT`, `REVIEW`, `AXIS`, `VERDICT`, `BREAKER`, `AUDIT` and `VERIFY` from the agents, and the headings of `SECURITY.md`. Trigger phrases in a skill description are the other exception, and stay multilingual. They start a skill only when the model may invoke it; the skills marked "you" above run when you type their command.

## Development

The hooks and the workspace CLI (`bin/`) are the only executable code here, and both are covered:

```
npm test
```

No dependencies — `node --test`, driving the hooks as subprocesses the way Claude Code actually invokes them. The scanner behind the `SubagentStop` guard lives in `hooks/lib/` so it can be driven by a fake chunk source: that is what turns "it stops at the first match" into something a test can prove, rather than a stopwatch reading that any implementation would pass. A separate suite checks that `hooks.json` still points at files that exist and that the report templates in `agents/*.md` still satisfy the guard. CI runs the same command on Linux and Windows, on Node 20 and 22, for every push and pull request.

## Workspace: worktrees or branches

Work in progress needs its own place, and how much isolation it needs depends on how many sessions run at once. `bin/workspace.mjs` gives each repository one of two modes, switchable at any time:

- **worktrees** — a small pool of long-lived worktrees beside the repository (`../<repo>-worktrees/slot-N`, folder and prefix configurable). Only the branch changes between tasks, so a warm slot is ready in seconds where a fresh `git worktree add` of a large monorepo takes minutes — and nothing is left lying around after the merge.
- **branches** — one checkout, one work branch per task. For a single session at a time; the guard keeps edits off the base branch.

```
node bin/workspace.mjs take feat/login    # worktrees: claim a slot (last line = its path) · branches: switch
node bin/workspace.mjs release            # refuses unpushed work
node bin/workspace.mjs init [--dry-run]   # propose a config from the repository, then write it
node bin/workspace.mjs mode branches      # or: mode worktrees · mode off · no argument shows the mode
node bin/workspace.mjs                    # status, with pull requests
node bin/workspace.mjs sweep [--yes]      # free slots that have merged or been abandoned
node bin/workspace.mjs provider auto      # who makes worktrees: pool · orca · auto (Orca in Orca sessions)
node bin/workspace.mjs prepare            # inside a worktree: copy and prepare steps, e.g. as Orca's setup line
```

Everything project-specific — mode, folders, base branch, protected paths and branches, what survives between tasks, which files to copy and which install steps to run when a lockfile changes — lives in the private `workspace.json`, so the repository itself gains nothing. The config names the main tree it belongs to (`"main"`), because its folder is named only after the repository's: a cloned repository with the same folder name is refused rather than handed your `prepare` steps. An older config without `"main"` is ignored until you add it — the session notice says exactly what to add.

**Opt-in, never imposed.** Without a `workspace.json` nothing changes: the hooks stay silent, the CLI refuses to act and the skill does not suggest itself, so a repository with its own worktree scripts or branch habits keeps them. `node bin/workspace.mjs init` proposes a config from the repository — base branch, where existing worktrees already live, code folders, caches, env files, the install step — with the reason for each value, and writes it only when asked (`--dry-run` to look first). `mode off` pauses a configured repository without deleting anything; `CLAUDIUS_WORKSPACE=off` switches the feature off everywhere.

**Orca as the worktree owner.** `"provider": "orca"` hands worktree creation to the [Orca](https://github.com/stablyai/orca) desktop app: `take` runs `orca worktree create` from the configured base, then the same `copy` and `prepare` steps, and `sweep --yes` removes merged worktrees through Orca, so its sidebar, terminals and cleanup rules stay in step. `"provider": "auto"` uses Orca only in sessions Orca started and the pool everywhere else. The edit guard, `status` and the session notice work the same with either provider.

How the worktrees mode fits Claude Code rather than working around it:

- **Sessions move in with `EnterWorktree`.** After `take`, the session enters the slot by path: working directory, shell, `CLAUDE.md` and write access follow, and so do subagents. Claude Code asks once to approve the move out of the repository. `"pool": ".claude/worktrees"` removes that prompt and allows jumping between slots, but puts slots inside the repository with paths long enough to trouble Windows tooling.
- **Nothing a teammate pulls changes.** Slots sit outside the working tree (or, inside it, behind the repository-local `.git/info/exclude`); claims live in `.git/claudius-slots`, beyond the reach of a `git clean`.
- **Slots cannot be swept away.** Each one carries a `git worktree lock`, which Claude Code's periodic worktree cleanup, `git worktree prune` and a plain `git worktree remove` all respect. A worktree without that lock is never treated as a slot, whatever its name.
- **Claims follow sessions.** A claim records the Claude Code session and process. `SessionEnd` frees the ending session's slots when nothing would be lost; a crashed session's slot is reclaimed when clean and pushed, and kept as `orphaned` — resumable by taking its branch — when it is not.
- **`claude --worktree` and subagent `isolation: "worktree"` are left alone.** A `WorktreeCreate` hook would replace that behaviour in every repository, not only the ones that opted in.

## Migrating from 0.1

Nothing you type changes: the skill names, the agent names and the invocations are identical. What changed underneath:

- `implement` split into a spine plus four reference files; the fast path is new.
- `grill` asks in rounds of pickable options, and its closing block uses English headings (`DECISIONS` / `OUT OF SCOPE` / `ACCEPTANCE CRITERIA` / `OPEN RISKS`) instead of Polish ones.
- Agents no longer force a Polish report; they answer in the user's language.
- The `SessionStart` hook no longer nags when a repository has no overlay.

## If you already run these files standalone

Installing the plugin on top of a `~/.claude/` copy of the same kit does **not** cleanly replace it:

- **Skills** coexist. Namespacing means `/implement` and `/claudius:implement` both stay available — two copies that will drift.
- **Agents** do not. A user or project `.claude/agents/` definition overrides a same-named plugin agent, so the plugin's agents stay inert until the originals are removed.
- **Hooks** double up. Both the `settings.json` entries and the plugin's `hooks.json` fire.

Pick one or the other: either keep the standalone files, or delete them and the hook entries from `settings.json` and let the plugin own the kit.

## Credits

The `diagnose`, `grill`, `domain-model` and `codebase-design` skills are adapted from [mattpocock/skills](https://github.com/mattpocock/skills) (MIT), as is the Fowler smell baseline used by the Standards review axis. The method of the `security-audit` skill and its agents — working from an invariant, the evidence gate, the severity anchors, a verifier that never found the claim it checks — is adapted from [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill) (MIT). The orchestrator, the agents, the hooks and the private-overlay convention are original.

MIT.
