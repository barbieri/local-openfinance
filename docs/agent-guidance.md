# Maintaining agent instructions

Repository instructions should explain decisions an agent cannot derive from the
code or enforce with a tool. Repeated descriptions of configuration, directory
layouts, and compiler rules become stale and compete with useful guidance.

## Enforce mechanical rules before removing prose

When reviewing an instruction, identify its authority:

- If configuration or code already defines the rule, link to that source instead
  of restating it.
- If a test, linter, type check, or hook can enforce the rule, add that check and
  verify that a deliberate violation fails before removing the instruction.
- If the rule requires judgment, keep it. Backup requirements, skill ownership,
  review routing, and coherent commits belong in this group.
- Keep domain contracts in `specs/` and analysis conventions in the owned
  analysis skill. Use `specs/README.md` to find behavior specifications.

Do not remove safety requirements just because a check enforces part of them.
For example, a hook can enforce QA execution but cannot decide whether a change
has enough behavioral coverage.

## Repository checks

`tests/repository-contracts.test.ts` checks runtime and package-manager pin
agreement, the Biome schema version, native SQLite dependency policy, required
QA gates, and pre-commit failure propagation. Its hook test invokes the real
hook with a substitute `pnpm` executable and checks that a QA failure reaches
the caller. `tests/pii-fixture-safety.test.ts` scans tracked files to block
mathematically valid Brazilian CPFs/CNPJs and Itaú accounts, non-synthetic
masked CPFs/card numbers, secrets, and local home paths from entering commits.

Biome and TypeScript configurations own formatting and compiler rules.
`tests/config.test.ts` checks example-config equivalence and defaults. Read those
sources rather than maintaining parallel descriptions in `AGENTS.md`.

## Keep live analysis read-only

Query-oriented app CLI commands share writable database initialization. Before
showing results, they can configure WAL, apply migrations, adopt reports,
backfill document keys, and rebuild FTS. `check-database` also opens the database
read-write without repair flags.

Use SQLite read-only connections for live analysis. Use those CLI commands only
against disposable snapshots when the task must not change data. Follow
`skills/local-openfinance-analysis/SKILL.md` for the analysis workflow.

## Evaluate instruction changes by task results

Less prose does not establish better agent correctness or speed. Check that
agents still complete representative tasks and follow safety constraints.
Keep domain guidance and judgment rules unless evidence shows they are
redundant or harmful. Do not edit locked installed skills as part of a local
instruction cleanup.
