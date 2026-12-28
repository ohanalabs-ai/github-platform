# 📌 github/dependencies/sha-pinning

This composite action pins GitHub Actions dependencies with two tools. It is the engine behind the reusable workflow
[`github-pr-sha-pinning.yaml`](../../../../.github/workflows/github-pr-sha-pinning.yaml) (INTEGRATE-269). All the logic
is TypeScript run through `actions/github-script` (`sha-pinning.ts`, `autocommit.ts`), with no npm dependencies.

## What each tool covers

| | [gh-actions-lock](https://github.com/github/gh-actions-lock) `v0.5.1` | gha-fix (`ghcr.io/marcellodesales/github-actions-sha-pinning`) |
|---|---|---|
| How it is installed | A release binary (`linux-amd64` / `linux-arm64`), downloaded by `fetch` and checked against the sha256 pinned in `sha-pinning.ts`. There is no "latest". | A Docker image, which must be digest-pinned (`…@sha256:<64 hex>`). Any other image is refused. |
| What it owns | Step-level `uses:` in `.github/workflows/*.y?ml`. It narrows `@v4` to an exact tag and records the resolved commits, transitive ones included, in `.github/workflows/actions.lock`. | Reusable-workflow calls (`jobs.<id>.uses: o/r/.github/workflows/x.yaml@ref`, which the lockfile does not lock, upstream #179) and composite `action.y?ml` files (which the lockfile does not accept). It rewrites them to `@<sha> # <ref>`. |
| What it does not cover | Composite `action.yaml` files and reusable calls. Local `./…` actions are skipped by `--ignore-local-actions`. This flag is required in our repos, because the `./.x/actions/…` sparse-checkout composites cannot be followed. | Nothing is excluded, but see the division of labour below. |

### Division of labour (`mergePins`)

The order is: gha-fix, then `mergePins`, then gh-actions-lock (fix mode) or `gh-actions-lock --verify` (verify mode).

When `lockfile: true`, a workflow file's step `uses:` lines belong to the lockfile. From gha-fix's rewrite, only the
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

Outputs: `changed` (`true`/`false`), `diff-file`, `changed-files` (comma list), `lockfile-result` and `pin-result`
(each one of `ok`, `findings`, `error` or `skipped`). The inputs are listed in [`action.yaml`](action.yaml).

`pin-scope: pr-changed-files` (the default) gets the PR's files from `pulls.listFiles` (paginated) and keeps only
root workflow files and `**/action.y?ml` files. Removed files and ignored directories are dropped. Outside a
`pull_request` event, the scope falls back to `all`. If no file is in scope, the pin step is skipped.

## Security notes

- **The gha-fix config is overridden.** By default gha-fix reads `./gha-fix.yaml` from the workspace, which a PR
  controls. That file can set `pin.api-server`, which would send the token to any host. This action therefore always
  passes `-c /etc/gha-fix/gha-fix.yaml`, an empty file written to `RUNNER_TEMP` and mounted read-only, and
  `-e GITHUB_API_URL=https://api.github.com`.
- **Only a read token reaches the tools.** `lookup-token` (default `github.token`) is the only credential either tool
  sees. Do not pass a write token.
- **Tokens never go on argv.** gh-actions-lock gets the token as `GH_TOKEN` in its process environment. gha-fix gets
  `-e GITHUB_TOKEN` (the name only), and Docker copies the value from the client's environment. The auto-commit push
  authenticates with `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0`/`GIT_CONFIG_VALUE_0` (an `http.extraheader`), which also
  lives only in the environment. The unit tests check all three.
- **The write token is minted last.** In the reusable's `fix` job, the tools run with the read token first. Only after
  that does the job join the tailnet, log in to Vault (GitHub OIDC), read the App record (as masked step outputs, not
  the job env), mint a GitHub App token scoped to this one repository (`contents: write` and `workflows: write`),
  commit and push without force, and revoke the Vault token. Neither tool ever sees the write token.
- **Fork PRs are verify-only.** The `fix` job requires `head.repo.full_name == github.repository`, and it stops if the
  branch moved since verify (`HEAD != pull_request.head.sha`).
- **Protect `actions.lock`.** Give `.github/workflows/actions.lock` (and `.github/workflows/`) a CODEOWNERS entry so
  that a lockfile change needs a platform review.
- **Review `owner_id` / `repo_id` changes in `actions.lock`.** A changed id for the same `owner/repo` means the name
  now points at a different (recreated or transferred) repository. That is a takeover signal. Never accept it with
  `--accept-moved`: this action never passes that flag.

## What the owner must create for auto-commit

1. A GitHub App, **vionix-workflow-pinner**, installed on the target repositories with *Contents: read & write* and
   *Workflows: read & write*. The workflows permission is needed because the fix edits `.github/workflows/*`.
2. Its record in Vault at `planeo/data/platform/services/github.com/vionix-workflow-pinner-app`, KV v2 mount
   `planeo`, with the keys `app_id` and `private-key` (PEM). The reusable's `app-secret-path` input points at it.
3. A Vault JWT role, **`gha-<owner>-workflow-pinner`** (for example `gha-ohanalabs-ai-workflow-pinner`), on the
   `github-jwt` auth path, with audience `https://github.com/<owner>`, bound to the owner's repositories. Its policy
   must allow **read** on that one record and nothing else.
4. Callers set `join-tailscale: true` with the org variables `TS_FEDERATED_CLIENT_ID` and `TS_FEDERATED_AUDIENCE`,
   because Vault is tailnet-only.

If any of these is missing, the `fix` job pushes nothing, its summary says `auto-commit unavailable: <reason>`, and
the job fails. The `verify` job is not affected.

## Running it locally

```sh
gh actions-lock --ignore-local-actions             # fix: rewrites the workflows + writes .github/workflows/actions.lock
gh actions-lock --verify --ignore-local-actions    # verify
docker run --rm -v "$PWD:$PWD" -w "$PWD" -e GITHUB_TOKEN -v /dev/null:/etc/gha-fix/gha-fix.yaml:ro \
  <pin-image> -c /etc/gha-fix/gha-fix.yaml pin --strict-pinning-202508
```

## Tests

- `sha-pinning.test.ts` and `autocommit.test.ts` (node:test, run by `actions-typescript-selftest.yaml`) cover the pure
  functions. They also run a full verify → fix → verify cycle against a real git repository built from `testdata/repo/`,
  with fake tools, and a real commit and push to a local bare remote.
- `sha-pinning-selftest.yaml` runs the real tools against `testdata/repo/` (job A), then runs this repository's PR
  through the reusable workflow (job B, dogfood, verify only).

The fixture at `testdata/repo/.github/workflows/fixture.yaml` never runs, because GitHub only executes a repository's
root `.github/workflows/`. Repository-wide runs must pass `ignore-dirs: testdata`.
