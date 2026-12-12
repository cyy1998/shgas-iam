---
name: implement
description: "Implement a piece of work based on a spec or set of tickets."
disable-model-invocation: true
---

Implement the work described by the user in the spec or tickets.

If the user passes a ticket reference, fetch it from the issue tracker and state its title before starting. If the reference is ambiguous, ask.

Write focused behavioral tests at public interfaces per [docs/engineering/testing.md](../../../docs/engineering/testing.md). For bug fixes with a cheap local repro, use the `t3-pstack` `tdd` skill when available.

Run typecheck, targeted tests, and scoped verification for the active environment per [docs/engineering/testing.md](../../../docs/engineering/testing.md). In an AFK sandbox, stay within affected-scope checks and `git diff --check`, and skip full-repo `pnpm verify`, full integration runs, and `pnpm test:e2e`.

Once done, call the Skill tool with "code-review" to review the work.

Commit your work to the current branch.
