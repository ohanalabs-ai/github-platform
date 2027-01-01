# 🧾 Artifact Keeper build records

Record CI runs as **builds** in [Artifact Keeper](https://github.com/artifact-keeper), with the `ak` CLI
(artifact-keeper-cli v1.12.0). A build record says which run produced what, and whether it worked: the run's
status, every job with its conclusion and link, and optionally the image, its SBOM, its attestations and its scan
counts.

| Piece | What it runs |
|---|---|
| [`create`](create/) | `ak builds create <name> --number … --metadata …` → output `build-id` |
| [`artifacts-add`](artifacts-add/) | `ak builds add-artifacts <id> --artifact name:path:sha256:size_bytes[:module]` (repeatable) |
| [`update`](update/) | `ak builds update <id> --status … --finished-at …` |
| [`record-run`](record-run/) | the three steps as ONE action, in the caller's last job: status from `toJSON(needs)`, the run's jobs, metadata, create → add-artifacts → update |
| [`lib/record.ts`](lib/record.ts) | validation, the `ak` argument arrays, the status mapping, the metadata, the summary (tests: `lib/record.test.ts`) |

The actions install and run `ak` through the capability [`actions/build/artifactkeeper`](../) (its `install.ts`,
sha256-pinned, and `run.ts`). They do not reimplement either. The token reaches `ak` only through its environment
(`AK_TOKEN`): `run.ts` masks it with `core.setSecret`, removes the step's raw `INPUT_*` variables from `ak`'s
environment, and never puts it on argv. Arguments are a JSON array handed to `exec`, never a shell string. Every flag is
passed as `--flag=value`, so a value starting with `-` stays a value, and the positional build name comes after `--`.

## `record-run`: record the whole run, from the caller's last job

The action takes a **URL and a token** and nothing else that reaches a network. It never joins a tailnet, never logs in,
never reads Vault and defines no `concurrency` (the [contribution rules](../../../../CONTRIBUTING.md)). The caller's job
does those first, in the **same job**, because a network join and a masked token do not cross jobs:

```yaml
jobs:
  docker: …
  scan: …
  scan-attest: …

  build-record:
    needs: [docker, scan, scan-attest]          # EVERY job of the run
    if: ${{ always() }}                          # runs after failures and cancellations too
    runs-on: ubuntu-latest
    permissions: { id-token: write, actions: read, contents: read }
    steps:
      # 1. the network — the CALLER's choice (here: a tailnet, Tailscale OIDC federated identity, no secret)
      - uses: ohanalabs-ai/github-platform/actions/network/tailscale/join@main
        with:
          oauth-client-id: ${{ vars.TS_FEDERATED_CLIENT_ID }}
          audience: ${{ vars.TS_FEDERATED_AUDIENCE }}
      # 2. the token — the CALLER's store (here: Vault, GitHub OIDC → JWT login → KV v2 → masked env AK_TOKEN)
      - uses: ohanalabs-ai/github-platform/actions/secrets/vault/fetch-secrets@main
        with:
          url: ${{ vars.VAULT_ADDR }}
          role: <a role bound to this repository and ref>
          audience: https://github.com/<owner>
          secrets: |
            <kv-mount>/data/<path-to-the-keeper-token> api_token | AK_TOKEN ;
      # 3. the record — URL + token only
      - uses: ohanalabs-ai/github-platform/actions/build/artifactkeeper/build/record-run@main
        with:
          keeper-url: https://keeper.example.com
          keeper-token: ${{ env.AK_TOKEN }}
          needs-json: ${{ toJSON(needs) }}
          image-ref: ${{ needs.docker.outputs.image_ref }}
          image-digest: ${{ needs.docker.outputs.image_digest }}
          image-keeper-path: docker-local/my-org/my-app   # optional: also attach the image as an artifact
```

Steps 1 and 2 are examples: a runner already inside the network drops step 1, and any store that yields a Keeper API
token (with `write:artifacts`) replaces step 2. A client org may wrap 1 + 2 in its own reusable or composite
("platform access") so every one of its private workflows reaches its services the same way.

What `record-run` does:

- 🧭 decides whether to record (see [Skips](#skips)) and computes the status from `needs-json`;
- 🧾 lists the run's jobs through the Actions API (`listJobsForWorkflowRunAttempt`, needs `actions: read`) and builds
  the metadata;
- creates the build, attaches the image artifact, and sets the final status, even when attaching failed;
- 📋 summarizes on every outcome.

By default (`fail-on-error: false`) a record that fails is reported in the summary and does not change the job's result.

### Why a downstream job, and not a `post:` hook

An action's `post:` hook runs at the end of **one** job and sees only that job. A run's outcome is known only once
**every** job has finished, and a failed or cancelled job is exactly what the record must capture. So the record is a
job of its own, placed last with `needs: [<every job>]` and `if: ${{ always() }}`. It receives `toJSON(needs)` (each
job's `result`) and reads the per-job details (names, conclusions, links, times) from the Actions API.

Composite actions cannot have a `post:` step at all: `runs.post` exists only for JavaScript (`node`) and Docker
actions. These three actions are composite (they compose `actions/github-script` steps), so they have none.

### Status

From `needs-json` (each job's `result`):

| results | status |
|---|---|
| any `failure` (or an unknown result) | `failed` |
| else any `cancelled` | `cancelled` |
| else at least one `success` (the rest `skipped`) | `success` |
| every job `skipped` | `cancelled` (nothing was built) |

An empty or invalid `needs-json` is an error: the job fails and the summary says why.

### Build number

Keeper stores `build_number` as an i32. The record uses `github.run_number` (per workflow, increasing). It never uses
`github.run_id`: run ids such as `52752025742` overflow an i32. `run_id` and `run_attempt` are kept in the metadata.
The default build name is `<owner>/<repo>/<workflow name>`, because `run_number` counts per workflow. A re-run
(a new `run_attempt`) records a second build with the same number; `metadata.run_attempt` tells them apart.

### Metadata: `build-record.v1`

```json
{
  "schema": "build-record.v1",
  "run_url": "https://github.com/<owner>/<repo>/actions/runs/<run_id>/attempts/<attempt>",
  "run_id": 52752025742, "run_attempt": 1, "run_number": 1234,
  "workflow_ref": "<owner>/<repo>/.github/workflows/ci.yaml@refs/heads/main",
  "job_workflow_ref": "<owner>/<repo>/.github/workflows/ci.yaml@refs/heads/main",
  "event": "push", "ref": "refs/heads/main", "sha": "<commit>", "actor": "<login>",
  "jobs": [{ "name": "docker / 🏗️ build", "conclusion": "success", "url": "https://github.com/…/job/…",
             "started_at": "2026-01-15T12:00:00Z", "completed_at": "2026-01-15T12:04:00Z" }],
  "image": { "ref": "ghcr.io/<owner>/<app>@sha256:…", "digest": "sha256:…" },
  "sbom": { "format": "spdx-json", "sha256": "<64 hex>", "artifact_name": "sbom" },
  "attestations": [{ "kind": "slsa-provenance", "id": "…", "url": "https://…", "rekor_log_index": 123 }],
  "scan": { "scanner": "trivy", "counts": { "critical": 0, "high": 2 } }
}
```

`image`, `sbom`, `attestations` and `scan` appear only when given. The record job's own entry in `jobs` is
`in_progress` (it is still running).

Limits: the whole metadata is at most 64 KiB (one argv string). Jobs fill what is left and a larger run keeps the
first ones with `"jobs_truncated": true`. `attestations-json` is at most 16 KiB and 20 entries (unknown keys dropped),
`scan-json` at most 8 KiB with at most 16 integer counts, `needs-json` at most 512 KiB. **Never** a token, a secret or a
Vault path: values shaped like a GitHub token, a JWT, a Vault token, an AWS key id, a private key or a KV v2 path are
refused. Free text (names, branch, commit message) loses control and bidi characters and is length-capped.

### Skips

The action skips, and its summary says why, when:

- `keeper-url` is empty;
- the event is a `pull_request` (or `pull_request_target`) from a fork: its code is untrusted and it gets no secrets.

A `keeper-url` that is not https, or carries credentials, is an error, not a skip. So is a `keeper-url` with an empty
`keeper-token`: the caller's job must fetch the token; this action never does.

### Auth

Any Keeper API token with the `write:artifacts` scope, passed as `keeper-token`. It reaches `ak` only as `AK_TOKEN`
(with `AK_INSTANCE` = `keeper-url`): `ak` takes it without a login or a configured instance. Keeper lets any principal
with that scope create a build (`POST /api/v1/builds`); only the build's creator or an admin may update it
(`PUT /api/v1/builds/{id}`) or attach to it (`POST /api/v1/builds/{id}/artifacts`). The three calls run in one step
sequence with one token, so the creator is the same. Typical tokens: a service-account API token kept in the caller's
secret store, or the short-lived result of Keeper's own CI OIDC exchange (`POST /api/v1/auth/ci/token`) done by the
caller.

### Inputs

| input | default | |
|---|---|---|
| `keeper-url` | — | the Keeper instance (https); empty → skip |
| `keeper-token` | — | required when `keeper-url` is set; fetched by the caller |
| `needs-json` | required | `${{ toJSON(needs) }}` |
| `build-name` | `<owner>/<repo>/<workflow>` | |
| `image-ref`, `image-digest` | — | `metadata.image` |
| `image-keeper-path`, `image-size-bytes`, `image-artifact-name` | —, `0`, the repository's last segment | attach `name:<path>:<digest hex>:<size>:image` |
| `sbom-format`, `sbom-sha256`, `sbom-artifact-name` | — | `metadata.sbom` |
| `attestations-json`, `scan-json` | — | `metadata.attestations`, `metadata.scan` |
| `ak-version` | `1.12.0` | must be pinned in `../install.ts` |
| `fail-on-error` | `false` | `true` → a failed record fails the step |

Outputs: `recorded`, `build-id`, `status`.

## Not verified

These actions are tested offline (`node --test lib/record.test.ts`, with the real `run.ts` against a fake `ak`; the
generated argv was parsed by the real `ak` v1.12.0 binary in a container with no network). They have not yet recorded a
build against a live Keeper instance.
