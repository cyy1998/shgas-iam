---
name: implement-spec
description: "Implement the result of /to-spec and /to-tickets in code."
disable-model-invocation: true
---

You have been provided a spec. This spec should have tickets associated with it, describing how to implement the spec.

Use the GitHub tracker and label conventions in [AGENTS.md](../../../AGENTS.md). Follow `../shgas-afk/docs/workflow/issues-and-afk.md` for issue and AFK operations. When the sibling checkout is absent, read [issues-and-afk.md](https://github.com/cyy1998/shgas-afk/blob/main/docs/workflow/issues-and-afk.md) or run `gh api repos/cyy1998/shgas-afk/contents/docs/workflow/issues-and-afk.md --jq '.content | @base64d'`.

The goal is the entire spec implemented on a single **integration branch**, with every ticket resolved the way the issue tracker closes work.

The tickets are not a list of steps. They are a **task graph** with blocking relationships between them. This means there is always a **frontier** of tickets which are ready to be grabbed.

Start every subagent with a fresh context window.

Communication to and from subagents should be sparse. Communicate primarily through **context pointers**: to the spec, tickets, research notes, and previous commits. Don't duplicate information already available via pointers.

**Implementer subagents** should be run in the background where possible for maximum concurrency.

## Steps

1. Read the spec and tickets to understand the task graph.

2. (optional) Use an **exploration subagent** to conduct any exploration required by the tickets - relevant codebase files or external documentation. Ensure the exploration subagent can save files - it should save its markdown notes in a directory outside the repo, accessible by all future subagents. This lets **implementer subagents** focus on implementation rather than exploration.

3. Create the integration branch and keep commits on it. Never open a Draft PR for code changes (rejected by `ci-gate`).

4. Use a fresh **implementer subagent** for each ticket, each in its own worktree on its own branch. Each implementer subagent:
   - confirms its worktree is based on the integration branch before starting, and resets onto it if not;
   - writes behavioral tests at public seams per [docs/engineering/testing.md](../../../docs/engineering/testing.md) while building the ticket (and uses `t3-pstack`'s `tdd` skill for bug fixes with cheap local reproductions when available);
   - merges the integration branch tip into its own branch before reporting done

5. Once an **implementer subagent** completes, merge its work to the integration branch with a **merger subagent**.

6. If this changes the **frontier** of available tickets, kick off more **implementer subagents** to work on the new tickets. This allows for maximum concurrency.

7. Once all tickets are complete, call the Skill tool with `code-review` on the integration branch. Fix all issues raised by the code review in a single fresh **implementer subagent**.

8. Once all tickets and review fixes are verified, if the issue tracker closes work through PRs or the user asks for one, open a Ready PR (`draft: false`) from the integration branch marked as closing the spec and tickets. Otherwise, resolve each ticket the way the issue tracker closes work and report the integration branch.

9. Clean up all **implementer subagent** worktrees.
