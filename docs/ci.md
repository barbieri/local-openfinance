# CI and test verification

The `QA / qa` check remains present on every pull request and default-branch push.
It runs the unchanged `pnpm run qa` gates for every change except a proven
README/spec-reference-only diff. This follows the measurement-first approach in
[Making CI faster and 95% cheaper](https://vincent.build/openclaw-ci-cost-reduction/),
not its repository-specific tools or savings claims.

## Scope selection

`scripts/ci-scope.mjs` accepts NUL-delimited paths. Only `README.md` and Markdown
under `specs/` are eligible for the inexpensive path. Source prompts, skills,
agent instructions, tests, dependencies, workflows, and mixed changes run all
gates. Missing bases, empty or malformed input, and unrecognized paths also run
all gates. `--no-renames` includes both old and new names, so moving a source
prompt into reference docs cannot bypass QA.

The existing QA job performs selection before package-manager setup or install.
The final `Run QA` step reports the reference-doc decision instead of skipping
the workflow, so branch protection does not wait on an absent check. No affected
source-test selection is attempted. Hosted timing and billing are not measured
locally.

## Portable style contract

`tests/fixtures/gustavo-style-tokens.json` is an independently exported snapshot
of the canonical Gustavo design. It records the source commit and SHA-256 hashes
of the source and exporter. The test compares both browser and chart tokens with
that literal contract. It needs neither Python nor sibling checkouts.

When adopting a canonical design release, export CSS with `--scope report` and
TypeScript with the canonical exporter, extract all six-digit hex colors in
lowercase sorted order, and update the snapshot with the matching source commit
and hashes. Review palette changes against the design, not against generated
application output. Never regenerate expectations from the files under test.
The portable test does not detect unpublished changes in an external checkout.

## Benchmark discipline

Compare the same suite, runtime, and host without overlapping QA/review commands.
Record multiple samples and distinguish test time from process startup. Keep
worker isolation and concurrency defaults unless equivalent repeated runs prove
a benefit. The initial worker-cap experiment was confounded by concurrent QA and
did not justify a configuration change.

Local three-run style-contract benchmark on Node 26.15.0 measured median
process time 0.533s before and 0.437s after, a 18.0% reduction.
The same two palette contracts remain covered; a one-token CSS mutation fails
the new test. The CI scope tests also reject a deliberately broken always-skip
classifier. Full QA after this change passed 878 tests across 124 files. These
measurements do not predict hosted runner cost or whole-workflow speed.
