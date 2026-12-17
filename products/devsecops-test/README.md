# devsecops-test

**Test results and code coverage for any dockerized test run**: the rewrite, under `github-platform`, of
the old Vionix
[`docker-compose-devsecops-test-workflow.yaml`](https://github.com/ohanalabs-ai/ohana-github/blob/main/.github/workflows/docker-compose-devsecops-test-workflow.yaml).

| Piece | Status |
|---|---|
| [`actions/test/junit-report`](../../actions/test/junit-report/README.md): JUnit XML / TAP → summary, sticky PR comment, check run + annotations, artifact, outputs | ✅ shipped |
| [`actions/test/coverage-report`](../../actions/test/coverage-report/README.md): Cobertura / JaCoCo / LCOV / Go → badge + Line/Branch/Complexity/Health table, thresholds, sticky PR comment, check run, artifact, outputs | ✅ shipped |
| [`.github/workflows/docker-compose-test.yaml`](../../.github/workflows/docker-compose-test.yaml): the reusable workflow that runs a caller's `docker-compose-tests.yaml` phase services and then the two composites; TypeScript in [`actions/test/compose-phase`](../../actions/test/compose-phase/); self-test [`docker-compose-test-selftest.yaml`](../../.github/workflows/docker-compose-test-selftest.yaml) | ✅ shipped ([below](#the-reusable-workflow)) |

First consumer: Kyverno Chainsaw in planeodev/planeo-infra (`--report-format JUNIT-TEST`).

## What the old workflow did (and where each part went)

| Old workflow | Here |
|---|---|
| `🧹 lint` job: `docker compose -f <lint-file> build/run lint \| tee lint-report.txt`, the output in a console block in the summary, optional problem matchers from `Viasat/vionix/problem-matchers` | the reusable workflow's `lint` phase (any phase): the console tail in the phase's summary; a lint tool that writes JUnit (eslint `-f junit`) also gets `junit-report`. Problem matchers are not ported |
| `✅️ test-code` job: `docker compose -f <test-file> build test` + `run test`, the service writing `test-report.xml` / `test-coverage.xml` into the checkout (bind mount via `CURRENT_DIR` in `.env`) | the caller's test step + `junit-report` / `coverage-report` |
| xmllint counts of `//testsuite/@errors\|failures\|skipped\|tests\|time` and `//coverage/@line-rate` | outputs of both composites (from every case, not just the first `<testsuite>`) |
| `irongut/CodeCoverageSummary` (Cobertura; `thresholds: "70 85"`, `fail_below_min`, badge, indicators) + "☂️ Code Coverage Results" sticky comment, collapsed | `coverage-report` (same thresholds, health and badge; plus JaCoCo / LCOV / Go) |
| `test-summary/test-summary-action` + an inline python JUnit → markdown table (✅/❌ per case, totals, overall status) | `junit-report` (also errors/skips, failure messages, suites, durations) |
| inline python that drops passing cases until the JUnit fits a 64 KB comment, "Some test case results were removed to fit to this comment" | `junit-report`'s comment sizing (passing cases dropped first, then failure output shortened) |
| two `marocchino/sticky-pull-request-comment` steps (`recreate: true`, `collapse-pr-comments`) | the built-in sticky comment (delete + recreate, `collapse`) |
| `upload-artifact` `test-results.xml` / `coverage-results.xml` / `native-coverage-results` | each composite's `artifact-name` (a native report is just another `upload-artifact`) |
| `📊️ report` job: SonarQube scan of the coverage file (path rewrite `/viasat/platform/cloud` → workspace, `SONAR_TOKEN`) | **not ported** — a separate scan concern with its own secret; a SonarQube composite can consume the uploaded artifact later |

## The `docker-compose-tests.yaml` contract

The old workflow's interface, kept for the reusable workflow: one compose file per repo
(`docker-compose-tests.yaml`; the old default names were `docker-compose-check-code.yaml` for lint), one
**service per DevSecOps phase** (`lint`, `test`, …), each built and run with `docker compose run`. A
phase writes its reports into a **bind mount of the checkout**, so they land in the workspace where the
composites read them:

```yaml
# docker-compose-tests.yaml (in the caller's repo)
services:
  test:
    build: { context: ., target: test }
    volumes:
      - ${CURRENT_DIR:-.}/build/reports:/app/build/reports   # → build/reports/junit.xml, coverage.xml
```

## The reusable workflow

[`docker-compose-test.yaml`](../../.github/workflows/docker-compose-test.yaml) (`workflow_call`) — the shape the
old workflow had, rebuilt on these composites. A `plan` job turns `phases` into a matrix; **one job per phase**
(`fail-fast: false`, so one red phase never hides another):

1. checkout the caller, then this repo's helpers at the workflow's own commit (`job.workflow_sha`);
2. [`compose-phase/phase.ts`](../../actions/test/compose-phase/phase.ts) (`actions/github-script`):
   `docker compose -f <file> build <phase>`, `run --rm <phase>` with `CURRENT_DIR=$GITHUB_WORKSPACE`, then
   `down -v` — the phase's commands, exit codes, duration and the tail of its console output in the job summary,
   on every outcome; the step fails on a non-zero build/run **after** setting its outputs;
3. `junit-report` + `coverage-report` with `if: always()` (sticky PR comment, check run, artifact — per phase);
4. a `📋 run summary` (`actions/github/run-summary`) with the step outcomes and the headline numbers.

| Input | Default | |
|---|---|---|
| `compose-file` | `docker-compose-tests.yaml` | relative to `working-directory` |
| `working-directory` | `.` | where `docker compose` runs |
| `phases` | `lint test` | compose service names, one job each (space/comma/newline) |
| `test-report-paths` | `build/reports/{phase}/junit*.xml` | `{phase}` = the service name; JUnit XML / TAP |
| `test-report-format` | `auto` | `auto` \| `junit` \| `tap` |
| `coverage-report-paths` | `build/reports/{phase}/coverage*` | a phase without coverage only warns |
| `coverage-report-format` | `auto` | `auto` \| `cobertura` \| `jacoco` \| `lcov` \| `go` |
| `coverage-thresholds` / `coverage-fail-below-min` | `70 85` / `false` | irongut-style; the coverage check run is created only with `coverage-fail-below-min: true` (below the low threshold it goes red) — otherwise coverage is the sticky comment + summary |
| `env` | `''` | **non-secret** `KEY=VALUE` lines exported to the compose run |
| `timeout-minutes` | `30` | per phase (give a kind phase more: call the workflow twice, once with a longer timeout) |
| `runner` | `ubuntu-latest` | |

Caller permissions: `contents: read`, `pull-requests: write`, `checks: write` (read-only on a fork PR: the
report steps warn, the phase still gates).

```yaml
# .github/workflows/ci.yaml (in the caller's repo)
jobs:
  tests:
    permissions: { contents: read, pull-requests: write, checks: write }
    uses: ohanalabs-ai/github-platform/.github/workflows/docker-compose-test.yaml@<sha>
    with:
      phases: unit integration
```

A phase that needs the host Docker daemon (a kind cluster) mounts `/var/run/docker.sock` in **its own** service —
the caller's compose file makes that trade-off; do not run such a phase for untrusted fork code with secrets.

Self-test: [`docker-compose-test-selftest.yaml`](../../.github/workflows/docker-compose-test-selftest.yaml) runs the
workflow on the fixture [`docker-compose-tests.yaml`](../../actions/test/fixtures/compose/docker-compose-tests.yaml)
(green `lint` + `unit`; a manual dispatch also runs a `fail` phase that must turn the callee red). Unit tests of the
TypeScript: `node --test actions/test/compose-phase/compose-phase.test.ts`.
