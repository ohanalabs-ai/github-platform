# 📌 github/dependencies/sha-pinning

This composite action pins GitHub Actions dependencies with two tools. It is the engine behind the reusable workflow
[`github-pr-sha-pinning.yaml`](../../../../.github/workflows/github-pr-sha-pinning.yaml) (INTEGRATE-269). All the logic
is TypeScript run through `actions/github-script` (`sha-pinning.ts`, `autocommit.ts`, `selftest.ts`), with no npm dependencies.
Its sibling composite [`commit/`](commit/action.yaml) applies a published patch and pushes it.

## `pin-method`

- **`inline`** (the default and our standard): gha-fix rewrites every `uses:` to `@<sha> # <ref>`. With
  `lockfile: true`, gh-actions-lock then runs with `--no-narrow`, which keeps those SHAs and writes `actions.lock` under
  them, transitive actions of remote composites included. `mergePins` is not used.
- **`lockfile`**: gh-actions-lock narrows step `uses:` to exact tags and holds the commits in `actions.lock`. gha-fix
  keeps only reusable-workflow calls and `action.y?ml` files (`mergePins`). This method needs `lockfile: true`.

Any other value, `inline` with `pin: false`, and `lockfile` with `lockfile: false` are refused before a tool runs. The
trade-offs and the probe evidence are in
[`products/devsecops-github/capabilities/sha-pinning.md`](../../../../products/devsecops-github/capabilities/sha-pinning.md#choosing-pin-method).

## What each tool covers

| | [gh-actions-lock](https://github.com/github/gh-actions-lock) `v0.5.1` | gha-fix (`ghcr.io/marcellodesales/github-actions-sha-pinning`) |
|---|---|---|
| How it is installed | A release binary (`linux-amd64` / `linux-arm64`), downloaded by `fetch` and checked against the sha256 pinned in `sha-pinning.ts`. There is no "latest". | A Docker image, which must be digest-pinned (`…@sha256:<64 hex>`). Any other image is refused. |
| What it owns | Step-level `uses:` in `.github/workflows/*.y?ml`. It narrows `@v4` to an exact tag and records the resolved commits, transitive ones included, in `.github/workflows/actions.lock`. | Reusable-workflow calls (`jobs.<id>.uses: o/r/.github/workflows/x.yaml@ref`, which the lockfile does not lock, upstream #179) and composite `action.y?ml` files (which the lockfile does not accept). It rewrites them to `@<sha> # <ref>`. |
| What it does not cover | Composite `action.yaml` files and reusable calls. Local `./…` actions are skipped by `--ignore-local-actions`. This flag is required in our repos, because the `./.x/actions/…` sparse-checkout composites cannot be followed. | Nothing is excluded, but see the division of labour below. |

### Division of labour (`mergePins`, `pin-method: lockfile` only)

The order is: gha-fix, then `mergePins`, then gh-actions-lock (fix mode) or `gh-actions-lock --verify` (verify mode).

With `pin-method: lockfile`, a workflow file's step `uses:` lines belong to the lockfile. From gha-fix's rewrite, only the
changed lines whose `uses:` value contains `/.github/workflows/` (reusable calls) are kept. Every line of an
`action.y?ml` file is kept. If gha-fix changes a file's line count, the original file is kept and a warning is
printed. With `lockfile-workflows` set, only the listed workflows are lock-owned, and gha-fix's output is kept whole
for every other workflow. With `lockfile: false`, gha-fix's output is kept whole everywhere.

## Modes

- **`verify`** (the default) runs both tools and collects the diff (`git diff`, plus files the tools created, such as
  `actions.lock`). It then writes an error annotation for each changed hunk, puts the diff in the job summary inside a
  fenced `diff` block (truncated at about 60 KB), writes the diff to `diff-file`, and **restores the tree**. A non-zero
  exit from `gh-actions-lock --verify` counts as a finding, and its output goes into the summary. The step fails when
  there are findings and `fail-on-findings` is set.
- **`fix`** does the same work but leaves the changes in the tree and sets the outputs. It **never commits**: the
  calling workflow does that.

A tool error (download, checksum, a non-zero gha-fix exit, a failed lockfile fix run) always fails the step and
discards that tool's edits. Any file the tools produce that is not a workflow, action or `actions.lock` file is
reverted. Every run writes a summary table with the lockfile and pin results, the files, and the next step.

Outputs: `changed` (`true`/`false`), `diff-file` (a binary-safe patch that `git apply --index` accepts on a clean checkout of the same commit, `actions.lock` included), `changed-files` (comma list), `lockfile-result` and `pin-result`
(each one of `ok`, `findings`, `error` or `skipped`), and `pin-method`. The inputs are listed in [`action.yaml`](action.yaml).

`pin-scope: pr-changed-files` (the default) gets the PR's files from `pulls.listFiles` (paginated) and keeps only
root workflow files and `**/action.y?ml` files. Removed files and ignored directories are dropped. Outside a
`pull_request` event, the scope falls back to `all`. If no file is in scope, the pin step is skipped.

## The commit composite (`commit/`)

[`commit/action.yaml`](commit/action.yaml) is the write side. It takes a patch (the `diff-file` of `mode: fix`, or the
`sha-pinning-patch` artifact of the reusable workflow), a `branch` and an `expected-sha`. It refuses to run when:

- the checked-out HEAD is not `expected-sha` (the branch moved after the patch was computed);
- the branch name is unusual (option-like, `..`, spaces, a `.lock` suffix and similar);
- the patch touches anything other than root workflow files, `action.y?ml` files or `actions.lock`, or contains a rename;
- `remote-url` carries credentials, or is not `https://` (or `file://`, which the tests use).

It then runs `git apply --index --binary`, commits as `github-actions[bot]`
(`41898282+github-actions[bot]@users.noreply.github.com`) and pushes `HEAD:refs/heads/<branch>` without force. The
`token` is used only by that push. Output: `commit`. A summary is written on every outcome.

## Callers

### Open source: just the GitHub token

```yaml
jobs:
  sha-pinning:
    uses: ohanalabs-ai/github-platform/.github/workflows/github-pr-sha-pinning.yaml@main
    permissions: { contents: read, pull-requests: read }
    with:
      auto-commit: true                                   # optional
    secrets:
      write-token: ${{ secrets.SHA_PINNING_WRITE_TOKEN }} # optional: fine-grained PAT / App token, contents + workflows write
```

- Without `write-token`, `verify` is the whole workflow: a red check with annotations and a diff.
- With `publish-patch: true`, the fix is also published as the `sha-pinning-patch` artifact for a job of your own to
  push, using outputs `patch-artifact-id`, `head-ref` and `head-sha`.
- `auto-commit: true` without `write-token` fails the fix job with "auto-commit needs secrets.write-token, or push from
  your own job with actions/github/dependencies/sha-pinning/commit".

The reusable workflow contains no secret system, no private network, no `id-token` and no App minting. A caller cannot
hand a token minted in an earlier job to `jobs.<id>.uses`: job outputs that carry secrets are dropped, and `secrets:`
only takes stored secrets. That is why the hand-over between the two sides is a patch artifact.

### Enterprise: our client `vionix-pr-sha-pinning.yaml`

```yaml
jobs:
  sha-pinning:
    uses: ohanalabs-ai/github-platform/.github/workflows/vionix-pr-sha-pinning.yaml@main
    permissions: { contents: read, pull-requests: read, id-token: write }
    with:
      tailscale-oauth-client-id: ${{ vars.TS_FEDERATED_CLIENT_ID }}
      tailscale-audience: ${{ vars.TS_FEDERATED_AUDIENCE }}
```

[`vionix-pr-sha-pinning.yaml`](../../../../.github/workflows/vionix-pr-sha-pinning.yaml) works in two jobs:

1. It calls the generic reusable with `publish-patch: true`.
2. Its `commit` job then joins the tailnet (federated identity), logs in to Vault, reads the App record (as masked
   outputs), mints an App token scoped to this repository (`contents` + `workflows` write), downloads the patch **by
   artifact id**, checks out `head-ref`, runs the commit composite (which refuses if HEAD != `head-sha`), and always
   revokes the Vault token.

**Why it is a reusable workflow and not steps in each caller.** The App's private key can write to every repository
the App is installed on. If the Vault login were in the caller's own workflow, the role could only be bound to a
repository or organization, and any same-repo PR could edit that workflow and read the key. Inside the reusable, Vault
binds the role to the OIDC claim `job_workflow_ref` =
`ohanalabs-ai/github-platform/.github/workflows/vionix-pr-sha-pinning.yaml@refs/heads/main`. Only that file, as merged
on main, can read the key: callers decide *when* it runs, never *what* it does.

**Other enterprises** should copy this client and bind their secret system to its `job_workflow_ref`.

## Security notes

- **The gha-fix config is overridden.** By default gha-fix reads `./gha-fix.yaml` from the workspace, which a PR
  controls. That file can set `pin.api-server`, which would send the token to any host. This action therefore always
  passes `-c /etc/gha-fix/gha-fix.yaml`, an empty file written to `RUNNER_TEMP` and mounted read-only, and
  `-e GITHUB_API_URL=https://api.github.com`.
- **Only a read token reaches the tools.** `lookup-token` (default `github.token`) is the only credential either tool
  sees, and the tools' processes get an environment stripped of the job's identity (`toolEnv`: no OIDC request token,
  runtime or cache tokens, `INPUT_*`, or other tokens). Do not pass a write token.
- **Tokens never go on argv.** gh-actions-lock gets the token as `GH_TOKEN` in its environment. gha-fix gets
  `-e GITHUB_TOKEN` (the name only), and Docker copies the value from the client's environment. The commit composite
  authenticates with `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0`/`GIT_CONFIG_VALUE_0` (an `http.<origin>/.extraheader`),
  set only on the push process. The unit tests check all three.
- **The write side is separate.** Tools run with the read token. The write token is used only by the commit
  composite, after the tools have finished. In the enterprise client it is minted in a different job.
- **Fork PRs are verify-only.** The fix and commit jobs require `head.repo.full_name == github.repository`, and both
  refuse a branch that moved after the patch was computed.
- **The patch is downloaded by id.** The enterprise client downloads the patch by artifact id, not by name, so another
  job in the same run cannot substitute its own artifact.
- **Protect `actions.lock`.** Give `.github/workflows/actions.lock` (and `.github/workflows/`) a CODEOWNERS entry so
  that a lockfile change needs a platform review.
- **Review `owner_id` / `repo_id` changes in `actions.lock`.** A changed id for the same `owner/repo` means the name
  now points at a different (recreated or transferred) repository. That is a takeover signal. Never accept it with
  `--accept-moved`: this action never passes that flag.

## What the owner must create for the enterprise client

1. A GitHub App, **vionix-workflow-pinner**, installed on the target repositories with *Contents: read & write* and
   *Workflows: read & write*. The workflows permission is needed because the fix edits `.github/workflows/*`.
2. Its record in Vault at `planeo/data/platform/services/github.com/vionix-workflow-pinner-app`, KV v2 mount
   `planeo`, with the fields `app_id` and `private-key` (PEM).
3. A Vault JWT role, **`gha-<owner>-workflow-pinner`** (for example `gha-ohanalabs-ai-workflow-pinner`), on the
   `github-jwt` auth path, with audience `https://github.com/<owner>`. It must be **bound to `job_workflow_ref` =
   `ohanalabs-ai/github-platform/.github/workflows/vionix-pr-sha-pinning.yaml@refs/heads/main`**, and its policy must
   allow **read** on that one record and nothing else.
4. The org variables `TS_FEDERATED_CLIENT_ID` and `TS_FEDERATED_AUDIENCE` (Vault is tailnet-only), and
   `SHA_PINNING_ENTERPRISE_READY=true` once 1–3 exist. That variable enables the enterprise self-test.

If any of these is missing, the `commit` job pushes nothing and fails, and its summary names the failing step. Verify
is not affected.

## Running it locally

```sh
# pin-method inline: SHA-pin every uses inline, then lock under the SHAs
docker run --rm -v "$PWD:$PWD" -w "$PWD" -e GITHUB_TOKEN -v /dev/null:/etc/gha-fix/gha-fix.yaml:ro \
  <pin-image> -c /etc/gha-fix/gha-fix.yaml pin --strict-pinning-202508
gh actions-lock --ignore-local-actions --no-narrow
# pin-method lockfile: exact tags + actions.lock
gh actions-lock --ignore-local-actions
# verify (either method)
gh actions-lock --verify --ignore-local-actions
```

## Tests

- `sha-pinning.test.ts` and `autocommit.test.ts` (node:test, run by `actions-typescript-selftest.yaml`) cover the
  pure functions. They also include:
  - a full verify → fix → verify cycle for each `pin-method` against a real git repository built from
    `testdata/repo/`, with fake tools (inline asserts `--no-narrow` and that the inline SHA survives the lock run);
  - the refusal of an invalid `pin-method` before any tool runs;
  - a check that the published patch applies to a clean clone;
  - real commit-composite runs against a local `file://` bare remote: a push, a refused moved HEAD, an odd branch, a
    missing https token and a foreign path;
  - a check that the token never appears on argv.
- [`sha-pinning-selftest-open-source.yaml`](../../../../.github/workflows/sha-pinning-selftest-open-source.yaml) is the
  general baseline. It uses only `github.token` and default inputs, with no other network or secret system. It runs:
  - the fixture verify → fix → verify with the real tools, once per `pin-method` (a matrix). Both runs must lock the
    transitive `actions/attest` of the remote composite `actions/attest-build-provenance`;
  - the commit composite pushing to a local bare repository;
  - the dogfood: this repository's PR through the reusable with `publish-patch`.
- [`sha-pinning-selftest-enterprise.yaml`](../../../../.github/workflows/sha-pinning-selftest-enterprise.yaml)
  depends on Vault and Tailscale. It is gated on `SHA_PINNING_ENTERPRISE_READY` and a workflow_dispatch on main. It
  runs the vionix client in self-test mode: the fixture's base and fix are pushed to a throwaway branch
  `selftest/sha-pinning/<run_id>`, `actions.lock` is asserted through the API, and the branch is deleted. When the
  gate is not met, it lists what is missing and succeeds.

The fixture at `testdata/repo/.github/workflows/fixture.yaml` never runs, because GitHub only executes a repository's
root `.github/workflows/`. Repository-wide runs must pass `ignore-dirs: testdata`.
