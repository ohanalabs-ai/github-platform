# devsecops-docker

Reusable workflow: [`docker-multiarch-cicd.yaml`](../../.github/workflows/docker-multiarch-cicd.yaml) — the full multi-arch Docker CI/CD pipeline: PR build, PR-close cleanup, a build on every push to the default branch, and a tag-triggered release with SLSA provenance attestation.

## Usage

```yaml
name: docker-image-ci

on:
  pull_request:
    types: [opened, synchronize, reopened, closed]
  push:
    tags:
      - 'v*'

jobs:
  docker-multiarch:
    uses: ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml@main
    with:
      registry: ghcr.io
      target-service: gha-fix
      platforms: linux/amd64,linux/arm64
      docker-compose-file-name: docker-compose.yaml
      dockerhub-registry: docker.io
      dockerhub-namespace: ${{ github.repository_owner }}
      # attestation-mode: auto   # default — public repo: GitHub attestations; private repo: none here → docker-image-attest.yaml
    secrets: inherit
```

Always reference `@main` — this is an internal, org-owned workflow repo, so callers are expected to track the latest reviewed version rather than pin a SHA (unlike third-party actions, which this org's own `actions-pin-version-setting-lint.yaml` requires pinning).

## Inputs

| Input | Default | Description |
|---|---|---|
| `github-actions-runner` | `ubuntu-latest` | Runner for every job |
| `github-job-timeout-minutes` | `10` | Per-job timeout; increase for slow multi-arch builds |
| `free-disk-space` | `false` | Before building (pr/ref/release builds), delete the hosted runner's unused preinstalled toolchains (.NET, Android, Haskell, CodeQL, Swift, Boost, PowerShell) and prune cached images: about 20-30 GB more disk. Use it when a large image fails with `ENOSPC` on a private repo's runner. Adds about 1-2 minutes and writes before/after free space to the run summary |
| `swap-size-gib` | `0` | Before building (pr/ref/release builds), add a swapfile of this many GiB on the hosted runner. Use it when the compiler peaks above the runner's RAM: the job loses its heartbeat or buildx fails with `error reading from server: EOF`. A release Rust build like Artifact Keeper's backend needs `20` on the 16 GB `ubuntu-24.04` runner. Writes swap and memory to the run summary |
| `docker-review` | `false` | On PRs, a `🐳 docker-review` job: computes the repo's **Docker build graph** (Mermaid: every Dockerfile stage, `FROM`/`COPY --from`/`RUN --mount from=` edges, the last stage highlighted as the runtime, compose services linked to their `target`) from the PR head and publishes it to the run summary. With the `anthropic-api-key` secret, it also runs `ohanalabs-ai/actions/cloud-native/reviewer-docker` with that graph in its prompt (sticky PR comment `## 🐳 Docker Build Review`). Never blocks the build |
| `docker-review-models` | `claude-sonnet-5-5,claude-opus-5-5,claude-haiku-5-5` | Models the reviewer tries in order |
| `registry` | `ghcr.io` | Default registry for all builds |
| `platforms` | `linux/amd64,linux/arm64` | Platforms passed to `docker buildx bake` |
| `docker-compose-context` | `.` | **Overrides the bake target's build context** (`<target>.context=<this>`), replacing the service's `build.context` from the compose file. In a monorepo set it to exactly that service's `build.context` (e.g. `./src/frontend`) — the default `.` makes the build look for `./Dockerfile` at the repo root |
| `docker-compose-file-name` | `docker-compose.yaml` | Compose file used by `docker buildx bake` |
| `docker-compose-target-service` | *(none)* | Bake target service name — only needed if the compose file defines more than one service |
| `docker-build-target` | `""` | Dockerfile stage to build (bake `<service>.target=<stage>`), overriding the service's `build.target` in the compose file. For a compose file written for local dev whose service builds a `dev` stage while the image to publish is the final one (`planeodev/docker-voting-app-example`'s `vote`: `target: dev` → `final`). Empty keeps the compose value. PR builds apply it here; the ref and release builds pass it to `ohanalabs-ai/actions/docker/ref-build` as `build-target`, which that action must support (see the PR that adds it) |
| `image-name-suffix` | `""` | Path suffix for monorepos publishing multiple images from one repo (e.g. `api` → `ghcr.io/<owner>/<repo>/api`). Empty preserves the legacy one-image-per-repo name. On Docker Hub the suffix is joined with a dash instead, since Docker Hub only allows one path segment |
| `dockerhub-registry` | `docker.io` | Optional Docker Hub registry hostname for release mirroring |
| `dockerhub-namespace` | `${{ github.repository_owner }}` | Optional Docker Hub namespace for release mirroring |
| `dockerhub-registry-username` | *(none)* | Optional Docker Hub username, for mirroring a release build |
| `dockerhub-registry-token` | *(none)* | Optional Docker Hub token, for mirroring a release build — pass as `${{ secrets.DOCKERHUB_TOKEN }}` from the caller |
| `attestation-mode` | `auto` | How the image gets verifiable provenance **in the build**: `auto` (public repo → GitHub attestations; private repo → `none` — sign with the org's key in a following [`docker-image-attest.yaml`](#sign-with-the-orgs-key-build--scan--attest) job), `github`, `cosign` (**explicit opt-in only: keyless Sigstore writes the private repo's name, workflow and digests to the PUBLIC Rekor log**), `none` |
| `push-attestations` | `"false"` | Legacy override: `"true"` forces GitHub attestations regardless of visibility (only works where GitHub Artifact Attestations exist) |
| `slsa-build-level` | `"2"` | The DECLARED SLSA Build level (1, 2 or 3). The [🔏 Build attestation](#-build-attestation) report prints it next to the level it detects and says so when they differ |
| `slsa-signer-workflow` | `ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml` | Reusable workflow identity used to verify artifact attestations with `gh attestation verify` (and the cosign keyless identity) |
| `attest-pull-requests` | `true` | PR builds are attested too (provenance + SBOM, or the cosign path) and the report verifies them. `false` skips every attestation step of `pr-build`; the report on a PR then says `❕ not attested — attest-pull-requests: false` and never fails. Merge and release builds are attested either way. See [PR attestation costs seconds](#pr-attestation-costs-seconds-not-minutes) |
| `pr-comment-layout` | `timeline` | How the PR comments look — see [PR comment layout](#pr-comment-layout-timeline-or-card). `timeline` (today): separate sticky comments. `card`: ONE sticky comment per image with every section in a fixed order. Passed to the embedded scan; a caller that runs `docker-image-security.yaml` / `docker-scan-attest.yaml` as its own job passes the same `pr-comment-layout` and `image-name-suffix` there |
| `trusted-signer-workflows` | `ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml` | Allow-list (comma/newline) of reusable workflows whose Build Signer URI can make the **detected** level L3 |

Use `secrets: inherit` in the caller (as in the example above) rather than declaring individual secrets — this workflow reads whatever registry/signing secrets it needs from the caller's own repo/environment secrets at the names it expects.

## Outputs

| Output | Set by | Description |
|---|---|---|
| `image_ref` | PR, ref or release build | Digest-pinned reference of the image this run built: `<base>/pr/<N>@sha256:…` on a PR, `<base>@sha256:…` on a branch or tag. Empty when nothing was built (closed PR) |
| `image_digest` | PR, ref or release build | The `sha256:…` digest of that image |
| `build_identity` | ref or release build | The build job's identity for provenance: base64(JSON) of its GitHub OIDC claims (`repository`, `ref`, `sha`, `workflow_ref`, `job_workflow_ref` = this reusable, `run_id`, …) — never the token. Feed it with `image_ref` to `docker-image-attest.yaml`. Empty on PR builds or without `id-token: write` |
| `builder_id` | ref or release build | The `builder.id` the provenance will carry (`https://github.com/ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml@<ref>`) |
| `image_tag`, `image_base`, `short_sha`, `effective_ref` | ref build only | Unchanged legacy outputs of the branch build |

## Compose an image scan after the build

Keep the scan a separate job in the caller that `needs` the build, so an image is scanned only
after its build succeeded, and a policy failure fails the run (shift-left):

```yaml
jobs:
  docker:
    uses: ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml@main
    # … with: as above
  scan:
    name: 🛡️ scan
    needs: docker
    uses: ohanalabs-ai/github-platform/.github/workflows/docker-images-devsecops-scan.yaml@main
    permissions: { contents: read, packages: read }
    with:
      images: ${{ needs.docker.outputs.image_ref }}
      severity-threshold: CRITICAL   # accept everything below CRITICAL
      options: '{"version":1,"allow-empty":true}'   # a closed PR builds nothing → nothing to scan
      artifact-prefix: imgsec
```

Keep the caller thin — only `needs`, `uses`, `permissions` and `with`. The policy decision and the
failure live inside the scan reusable: its report job exits non-zero on `policy-fail`, so the run
goes red there (shift-left). An empty `image_ref` (closed PR) is handled by the scanner's own
`allow-empty` option, not by a caller-side `if:`.

## Jobs

- **🏗️ pr-build** — builds and pushes a preview image for an open PR, tagged three ways: `pr/<N>:<sha>` and `pr/<N>:<sha7>` (GitHub's test *merge* commit, `GITHUB_SHA` on a `pull_request` run) and `pr/<N>:head-<head-sha>` (the PR's own head commit, full SHA; what a consumer that only knows the PR head, such as an Argo CD ApplicationSet PullRequest generator `{{head_sha}}`, deploys).
- **🗑️ pr-delete** — deletes the preview PACKAGE `<repo>[/<image-name-suffix>]/pr/<PR-number>` when the PR closes (merged or not). Each PR image is its own GHCR package, not a tag. It uses the caller repo's `GITHUB_TOKEN` (the one `pr-build` pushed with, so the repo has Admin on the package); the caller must grant `packages: write`. No secret to set. A 404 is accepted only as "this PR pushed no image"; any other status (e.g. 403: grant the repo Admin on the package) fails the job. Before 2026-11-15 the job ignored `image-name-suffix`, deleted a package that never existed, and passed green. Pre-existing leftovers are pruned by the owner script, not CI (GitHub App tokens and `GITHUB_TOKEN` cannot list org packages).
- **🧱 ref-build** — builds on every push to the default branch (floating `:main` + immutable `:main-<sha7>` tags).
- **🏷️ release** — builds and publishes a release on a `v*` tag push, optionally mirroring to Docker Hub.
- **📝 github-release** — finds the tag's GitHub Release (drafts included) or creates a draft; the `🛡️ slsa` job then adds the verified image/digest/attestation section and publishes it. Several caller workflows on one tag (one per image of a monorepo) share ONE release: the job reuses an existing draft, and when two runs create drafts at the same moment the lowest id is kept and each run deletes only its own duplicate (never a published release). Each image writes its own section (`<!-- slsa-report:<image-name-suffix>:start/end -->`, sorted by suffix; a repository without `image-name-suffix` keeps the single `<!-- slsa-report:start/end -->` pair, unchanged) — before, every image's run replaced the previous image's section. TypeScript: [`actions/docker/release`](../../actions/docker/release/release.ts).
- **🛡️ slsa** (job id `slsa-report`) — the [🔏 Build attestation](#-build-attestation) report ([`actions/docker/build-attestation`](../../actions/docker/build-attestation/README.md), TypeScript; it replaced the deprecated bash action `ohanalabs-ai/actions/docker/slsa-report@main`). Runs for PR, ref and release builds, re-verifies the digest itself and reports which mechanism attested it. Outcomes (unchanged): ✅ **verified** (`github` or `cosign`) · ❕ **not attested — informational** (`attestation-mode: none`, a private repo on the GitHub-only path, a fork PR) · ❌ **verification failed** (an attestation was expected but does not verify — the only red case). Job outputs: `level`, `status`, `verified`.
- **🧾 slsa-attester** — not a job of this workflow: a separate reusable (`slsa-attester.yaml`), see below.

### 🔏 Build attestation

One markdown section, `# 🔏 Build attestation — <PR build | merge build | release build> · <ref>`, in the job summary
of every run, inside the image's ONE sticky PR comment (the `<!-- docker-meta… -->` comment `pr-build` writes; the merged
PR's ref build updates the same comment — on a `pull_request` `closed` run directly, on the merge commit's `push` run
(`ref-build-on-merge: false`) by finding the one PR merged as that commit into the pushed branch; never on a fork PR) and,
for a verified release, in the release notes. It shows, per attestation that VERIFIED in the report job: the GitHub
attestation pages (provenance and SBOM — from `actions/attest-build-provenance` / `actions/attest-sbom` v4.1.0 own
`attestation-url` outputs, for PR, merge and release builds: `ref-build` / `release-build` call the
`ohanalabs-ai/actions/docker/ref-build` composite with `push-attestations: "false"` and attest in the job), the predicate type,
the public-ledger record (`https://search.sigstore.dev/?logIndex=<N>` only when the bundle's log id is the public-good
Rekor; an unknown log prints the index and "private log — no public link"; no entry → "no transparency-log entry
available"), the digest, image, commit, workflow file @ ref, build signer, trigger, runner environment, run and source
visibility (all from the verified certificate; "Workflow file @ ref" and "Build signer" link to the workflow file at that
ref — `refs/heads/x` → `blob/x`, `refs/tags/v` → `blob/v`, a PR's ephemeral `refs/pull/N/merge` → `blob/<source commit>`,
the signer → `blob/<signer digest>` — only when the certificate value matches the strict
`https://github.com/<owner>/<repo>/.github/workflows/<file>@<ref>` shape; anything else stays plain text), the Vault Transit deploy stamp when `scan: scan-attest` ran (its
`tlog-index`), and copy-paste verify commands (`gh attestation verify`, `cosign verify`, `rekor-cli get`).

**Detected SLSA Build Level** — computed only from the verified certificate claims, never from the predicate:

| Level | When |
|---|---|
| L0 | no attestation verifies |
| L1 | verifies, but `runnerEnvironment` is not `github-hosted` (or absent — `cosign verify --output json` never carries it: the new Sigstore bundle format carries no claim at all, the old one only the deprecated workflow OIDs; the cosign row then shows the identity + issuer cosign enforced) |
| L2 | verifies on a GitHub-hosted runner, but the Build Signer is not on `trusted-signer-workflows`, or is the caller's own workflow |
| L3 | verifies on a GitHub-hosted runner AND the Build Signer URI starts with `https://github.com/<allow-listed path>@` AND it is a different workflow file than the Build Config URI |

The declared `slsa-build-level` is printed next to it. Detected from certificate claims; this is not a SLSA certification.
Report digests, never tags: a tag can move to an unsigned image (a real case: a `main-<sha7>` tag pointed at an unsigned
digest while the stamp signed another one — see `ref-build-on-merge`).

Sample, rendered from the synthetic fixture `actions/docker/build-attestation/fixtures/gh-attestation-verify.synthetic.json`
(made-up digest; certificate fields of a real public PR build):

<details><summary>sample <code># 🔏 Build attestation</code> section</summary>

#### 🔏 Build attestation — PR build · `<PR head branch>` (sample)

**Status:** ✅ verified (github)

**Detected SLSA Build Level:** L3 — verified on a GitHub-hosted runner; signed by the allow-listed reusable workflow `ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml`, distinct from the caller's workflow.

**Declared SLSA Build Level:** L2 — **differs from the detected level L3**.

> Detected from certificate claims; this is not a SLSA certification.

| | |
|---|---|
| Image | [ghcr.io/planeodev/docker-voting-app-example/result/pr/14](https://github.com/orgs/planeodev/packages/container/package/docker-voting-app-example%2Fresult%2Fpr%2F14) |
| Digest | `sha256:5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e` |
| Commit | [`562f687`](https://github.com/planeodev/docker-voting-app-example/commit/562f687c079a054d19904abbe939d451eecc6252) |
| Workflow file @ ref | [`https://github.com/planeodev/docker-voting-app-example/.github/workflows/docker-multiarch-cicd-result.yaml@refs/pull/14/merge`](https://github.com/planeodev/docker-voting-app-example/blob/562f687c079a054d19904abbe939d451eecc6252/.github/workflows/docker-multiarch-cicd-result.yaml) |
| Build signer | [`https://github.com/ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml@fda4c411829a10e7a36b87cbe4452ea61f3293a7`](https://github.com/ohanalabs-ai/github-platform/blob/fda4c411829a10e7a36b87cbe4452ea61f3293a7/.github/workflows/docker-multiarch-cicd.yaml) @ `fda4c411829a10e7a36b87cbe4452ea61f3293a7` |
| Trigger | `pull_request` |
| Runner environment | `github-hosted` |
| Run | [https://github.com/planeodev/docker-voting-app-example/actions/runs/52752025810/attempts/1](https://github.com/planeodev/docker-voting-app-example/actions/runs/52752025810/attempts/1) |
| Source visibility | `public` |
| Report run | [this workflow run](https://github.com/planeodev/docker-voting-app-example/actions/runs/52752025810) |

##### GitHub SLSA attestations / public ledger

| Attestation | Predicate type | Public ledger record |
|---|---|---|
| [Provenance #88902391](https://github.com/planeodev/docker-voting-app-example/attestations/88902391) | `https://slsa.dev/provenance/v1` | [Rekor log index 4650824601](https://search.sigstore.dev/?logIndex=4650824601) · integrated 2026-12-30T12:43:00.000Z |
| SBOM (attestation page URL not reported by the build step — this sample predates attest-sbom v4.1.0) | `https://spdx.dev/Document/v2.3` | [Rekor log index 4650831074](https://search.sigstore.dev/?logIndex=4650831074) · integrated 2026-12-30T12:43:19.000Z |

##### 🔏 Planeo deploy stamp (Vault Transit)

* Stamp: ✅ produced and round-trip verified by the deploy-stamp job
* Public ledger record: not logged (tlog: none)
* Not a certificate: the stamp does not change the detected level.

##### How to verify it yourself

```sh
gh attestation verify oci://ghcr.io/planeodev/docker-voting-app-example/result/pr/14@sha256:5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e --repo planeodev/docker-voting-app-example --signer-workflow ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml
gh attestation verify oci://ghcr.io/planeodev/docker-voting-app-example/result/pr/14@sha256:5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e --repo planeodev/docker-voting-app-example --signer-workflow ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml --predicate-type https://spdx.dev/Document/v2.3
cosign verify --key cosign.pub --new-bundle-format=false --insecure-ignore-tlog=true ghcr.io/planeodev/docker-voting-app-example/result/pr/14@sha256:5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e
rekor-cli get --log-index 4650824601
rekor-cli get --log-index 4650831074
```

</details>

#### PR attestation costs seconds, not minutes

`actions/attest-build-provenance` + `anchore/sbom-action` + `actions/attest-sbom` on a PR build take seconds (one
Fulcio certificate, one Rekor entry, one registry push each, plus the SBOM scan of the image). The minutes-long wait
people associate with "attestation" was the slsa-framework attester's `watch` loop, which waits for every other job of
the run — now a separate opt-in reusable ([🧾 slsa-attester](#-slsa-attester-experimental-a-separate-reusable--slsa-attesteryaml)).
`attest-pull-requests: false` is for repositories that do not want PR images in the public transparency log or the
attestations API at all, not a speed switch.

### 🧾 slsa-attester (experimental, a separate reusable — `slsa-attester.yaml`)

The slsa-framework attester is **not** a job of this workflow. A caller adds it as its own job:

```yaml
  slsa-attester:
    needs: docker                                   # the build is finished and its digest is known
    if: startsWith(github.ref, 'refs/tags/')        # release tags only (recommended)
    uses: ohanalabs-ai/github-platform/.github/workflows/slsa-attester.yaml@<sha>
    permissions: { id-token: write, actions: read, contents: read }
    with:
      subject-digest: ${{ needs.docker.outputs.image_digest }}
```

**Why not inside this workflow?** Because of permissions. The attester reads the run's jobs (`actions: read`). A job inside a reusable workflow may only ask for what its caller granted. GitHub checks that when the run starts, even for a job whose `if` is false. Most callers grant no `actions` permission, so such a job would make every one of them fail at startup.

**Where does the "20-minute hold" come from?** From the attester's `watch` loop, not from the transparency log.
- `slsa-attester watch` polls the run every 15 s until **every other job of the run** has completed. It excludes only its own job. Then it signs. Source: `slsa-framework/attester` `internal/gha/watch.go`, `Wait` / `jobsCompleted`.
- 20m is the action's default `timeout`, the maximum wait. This reusable sets `10m`.
- The Rekor upload is a few seconds at the very end.

In practice:
- With `needs: docker`, the build is already done. The attester then waits only for the caller's jobs that run at the same time (scan, deploy stamp): a few minutes.
- **No job may `needs` the attester.** Such a job stays pending while the attester waits for it, so the attester holds until `timeout` and fails. The job is `continue-on-error`, so the run goes on.
- `watch-jobs` names the jobs to wait for, exactly as the run shows them (`"<caller job> / <job>"`).

**What it does and does not do:**
- It writes `provenance.intoto.json` on its runner only. The file is **not** uploaded, because that would be a second step and the attester refuses shared jobs. It is not attached to the image, and the 🔏 report does not verify it.
- The **🔏 Build attestation** report's detected level comes from `actions/attest-build-provenance`. That action runs inside this reusable workflow, so its certificate's Build Signer is this workflow, distinct from the caller. That is GitHub's documented way to reach SLSA Build L3, and the attester is not needed for it.
- `slsa-framework/slsa-verifier` is archived (2026-12); its successor is `slsa-framework/verifier`. The attester is v0.1.x. Not validated in a live run.

## PR comment layout: `timeline` or `card`

`pr-comment-layout` (on `docker-multiarch-cicd.yaml`, `docker-image-security.yaml` and `docker-scan-attest.yaml`) decides
how the bot comments look on a PR. Writers: `pr-build` / `ref-build` (🐳 build metadata, `actions/docker/pr-card/meta.ts`),
`🛡️ slsa` (🔏 Build attestation + deploy stamp, `actions/docker/build-attestation/run.ts`), `docker-image-security.yaml`
(🧾 SBOM + 🛡️ vulnerabilities, `actions/docker/image-security/comment.ts`).

**`timeline`** (default — what every PR shows today): one sticky comment per writer and image, with the existing markers,
so open PRs keep updating the same comments.

```text
🤖 <!-- docker-meta: vote -->                         ## Docker image metadata — ghcr.io/…/vote/pr/14:b26cbd7  (+ # 🔏 Build attestation)
🤖 <!-- image-security:ghcr.io/…/vote/pr/14 -->      # :jigsaw: SBOM Report … ## :shield: Vulnerabilities …
🤖 <!-- docker-meta: result -->                       …
```

**`card`**: ONE sticky comment per image, marker `<!-- pr-card[: <image-name-suffix>] -->`, its sections always in this
order — whichever job finishes first:

```markdown
<!-- pr-card: vote -->
# 📋 CI report — `vote`

<!-- section:build -->
## 🐳 Build — PR build · `ghcr.io/planeodev/docker-voting-app-example/vote/pr/14:b26cbd7`
| Property | Value |  … Image · Digest · Run, then Tags (and Labels, collapsed)
<!-- /section:build -->

<!-- section:sbom -->
## 🧾 SBOM
* Image / Revision / Digest / SBOM / Scanner, then the collapsed Dependencies table
<!-- /section:sbom -->

<!-- section:vulnerability-scan -->
## 🛡️ Vulnerability scan — ✅ pass
* Policy / Gate, the Severity | Total | Fixable | Unfixed table, Top fixes,
  then one CLOSED <details> per severity: "CRITICAL — 9 finding(s)", "HIGH — 178 finding(s)", …
<!-- /section:vulnerability-scan -->

<!-- section:build-attestation -->
## 🔏 Build attestation — PR build · `feature/vote`
<!-- /section:build-attestation -->

<!-- section:deploy-stamp -->
## 🔏 Planeo deploy stamp (Vault Transit)        ← only when scan: scan-attest ran
<!-- /section:deploy-stamp -->
```

Each writer replaces ONLY its own `<!-- section:<name> -->` block and keeps the others byte for byte. GitHub has no ETag on
issue comments, so a writer re-reads the comment right before its update (and starts over when it changed), re-reads it
after the update (and rewrites when its section is gone), and when two writers create the card at the same moment the
lower comment id wins and the other is deleted and merged into it. Residual race: a writer that reads between another
writer's pre-update check and its update can still drop that section once; it reappears with that job's retry or the
next run. The card stays under GitHub's 65 536-character limit: the scan sections get a smaller budget (fewer finding
rows; the rest is counted and stays in the artifact) and an oversized section is replaced by a pointer to the run summary.
The run summaries are the same in both layouts.

A caller that runs the scan as its own job passes the layout AND the build's suffix there, so the scan lands in the same card:

```yaml
  docker:
    uses: ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml@main
    with:
      image-name-suffix: vote
      pr-comment-layout: card
  scan:
    needs: docker
    uses: ohanalabs-ai/github-platform/.github/workflows/docker-image-security.yaml@main
    with:
      image: ${{ needs.docker.outputs.image_ref }}
      image-name-suffix: vote
      pr-comment-layout: card
```

Switching an open PR from `timeline` to `card` leaves its old comments in place (they stop updating); the card appears next to them.

## Prerequisites for a calling repo

1. A `docker-compose.yaml` (or the name passed via `docker-compose-file-name`) with at least one buildable service.
2. Registry credentials available to the caller — either the default `GITHUB_TOKEN` for `ghcr.io` (already permitted via `secrets: inherit`), or explicit Docker Hub credentials if mirroring there.
3. For SLSA attestation: the repo's Actions permissions must allow `id-token: write` and `attestations: write` (set in the caller's `permissions:` block, not this reusable workflow's own — a caller must grant them explicitly per GitHub's reusable-workflow permission model).

## Caller concurrency — never let the PR cleanup cancel the release build

A caller that triggers on `pull_request: [opened, synchronize, reopened, closed]` (closed → `pr-delete`) and `push`
must NOT group on `github.ref` alone: for a **merged** PR's `closed` run GitHub sets `github.ref` to the base
branch (`refs/heads/main`), so the cleanup lands in the main push build's group and, with `cancel-in-progress:
true`, cancels the release build seconds in (planeodev/claude-agents 2026-10-26: 8 of 9 `main-<sha7>` images
never published). Use:

```yaml
concurrency:
  group: <workflow-name>-${{ github.event_name }}-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' && github.event.action != 'closed' }}
```

PR builds still supersede each other per PR; push/dispatch (release) builds are never cancelled. The reusable's
own group (`docker-multiarch-cicd.yaml`) is per event + PR number + image for the same reason.

### Merge builds: `ref-build-on-merge`, and why concurrency does not help

`ref-build` runs on `push` **and** on a merged `pull_request` `closed` event. A caller that builds on `push` to the merge
target therefore gets two full builds of the merge commit; they are not reproducible, push the same tags
(`<sha>`, `<branch>-<shortsha>`) with different digests, and only the push run is scanned and stamped, so the tag can end
up on an unsigned image (artifact-keeper runs 52743055890 / 52743055800, 2026-12-30). Those callers should set
`ref-build-on-merge: false` (default `true` keeps today's behaviour for callers whose `push` trigger has path filters).
`pr-delete` still runs on close. The two events are different runs, so `concurrency` groups do not dedupe them (they only
serialize). The embedded scan / stamp never run on a closed pull_request, whatever this input says.

## Planeo deploy stamp (scan + attest) — ONE job after any build

Owner rule (2026-10-13): **scan + attestation is what every repository adds to meet the security
posture.** [`docker-scan-attest.yaml`](../../.github/workflows/docker-scan-attest.yaml) bundles it:
`docker-image-security` (scan) → `docker-image-attest` (SLSA provenance + SBOM with the org's Vault
Transit key, no public log) → a `📋 summary` that classifies the image's proofs. Add one job after the
build — nothing else changes in the caller:

```yaml
  scan-attest:
    needs: build                       # the job calling docker-multiarch-cicd.yaml
    permissions: { contents: read, packages: write, id-token: write, attestations: read, pull-requests: write }
    uses: ohanalabs-ai/github-platform/.github/workflows/docker-scan-attest.yaml@main
    with:
      image: ${{ needs.build.outputs.image_ref }}
      build-identity: ${{ needs.build.outputs.build_identity }}
      builder-id: ${{ needs.build.outputs.builder_id }}
      tailscale-oauth-client-id: ${{ vars.TS_FEDERATED_CLIENT_ID }}   # org variables (identifiers, not secrets)
      tailscale-audience: ${{ vars.TS_FEDERATED_AUDIENCE }}
      # severity-threshold: CRITICAL    # default NONE = report-only; a failed gate = no stamp
```

**Classification** (shown in every run's summary):

| Proof | Made by | When | Ledger | Trusted by |
|---|---|---|---|---|
| 🌐 **public provenance** | the build (`docker-multiarch-cicd`, `attestation-mode: auto`) | PUBLIC repositories | public Sigstore Rekor (GitHub artifact attestation) | anyone — `gh attestation verify`; **not** Planeo admission |
| 🔏 **Planeo deploy stamp** | `docker-scan-attest` (scan + Vault attest) | push / `workflow_dispatch` on a signing ref (default `main`, `develop`) | none public (Vault Transit; a private Vionix Rekor later — INTEGRATE-32) | **Planeo admission** (`<org>-approved-build` ClusterImagePolicy) |
| 🧪 **PR stamp** | `docker-scan-attest` with `sign-pull-requests: true` | same-repo `pull_request` (opt-in, the client's switch) | none public (Vault Transit key `github-pr-images`, one for both orgs) | **nobody's admission** — it proves the signing path on the PR, verified against `refs/pull/<n>/merge` |

A public repo gets **both**; a private repo gets the deploy stamp only. Pull requests are scanned (and
PR-commented); by default they are not stamped — the push build of the merge is.

**PR signing is the client's decision** (`sign-pull-requests: true`, INTEGRATE-268). A same-repo PR is
then stamped with a **separate key** (`github-pr-images`, Vault role `gha-pr-image-signer` — ONE pair for
planeodev and ohanalabs-ai, bound to both org ids, event `pull_request` + `docker-image-attest.yaml@refs/heads/main`;
the verify CUE still pins the org), re-verified with its public key
only, and a PR that ends without a verified PR stamp **fails** — the reviewer sees the proof before
merging. Admission keeps trusting `<org>-ci-images` only: a same-repo branch can edit its own caller,
so a PR must never produce a deployable digest. Forks (no OIDC token) and `pull_request_target`
never sign; the release key is refused on a PR (`policy.ts` `decide()`, re-checked in `sign.ts`).

```yaml
  scan-attest:
    needs: docker
    uses: ohanalabs-ai/github-platform/.github/workflows/docker-scan-attest.yaml@<sha> # main
    with:
      image: ${{ needs.docker.outputs.image_ref }}
      build-identity: ${{ needs.docker.outputs.build_identity }}   # same-repo PR builds emit it too
      builder-id: ${{ needs.docker.outputs.builder_id }}
      sign-pull-requests: true                                       # default false
      # pr-vault-role / pr-transit-key default to gha-pr-image-signer / github-pr-images
```

A push/dispatch on a signing ref that
ends **without** a stamp fails the summary job (the stamp was expected). Secretless: the tailnet join
uses the org's Tailscale OIDC federated identity and the Vault login GitHub OIDC (role
`gha-<org>-image-signer`); the repo needs no secret. Outputs: `stamped`, `key-ref`, `scan-status`, `vuln-attested`, `report-artifact`. Opt-ins: `attest-vuln: true` (also attest the scan result, cosign `vuln`, after the provenance stamp), `keeper-url` / `keeper-repository`.

## Two shapes: a separate job, or embedded in the build

The same reusables serve both; the caller chooses. **Default: neither** — `docker-multiarch-cicd.yaml` only builds.

**(a) A separate job** (above): the caller adds `docker-image-security.yaml` or `docker-scan-attest.yaml` after the build.

**(b) Embedded**: the caller sets inputs on the build job, and the build workflow runs the scan / the stamp itself
(`needs` its build jobs, uses their `image_ref`, `build_identity`, `builder_id`; never on the PR-close path):

```yaml
jobs:
  docker:
    uses: ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml@main
    permissions: { contents: write, packages: write, id-token: write, attestations: write, artifact-metadata: write, pull-requests: write }
    with:
      docker-compose-file-name: docker-compose.yaml
      scan: scan-attest               # none (default) | scan | scan-attest
      severity-threshold: HIGH        # "" = CRITICAL for scan, NONE (report only) for scan-attest
      attest-vuln: true               # also attest the scan result (cosign `vuln`) once the provenance stamp exists
      keeper-url: https://artifactkeeper.platform.planeo.dev
      tailscale-oauth-client-id: ${{ vars.TS_FEDERATED_CLIENT_ID }}   # org variables, not secrets
      tailscale-audience: ${{ vars.TS_FEDERATED_AUDIENCE }}
```

| Input | Default | |
|---|---|---|
| `scan` | `none` | `none` · `scan` (`docker-image-security`: report + policy gate) · `scan-attest` (`docker-scan-attest`: scan, then the Planeo deploy stamp) |
| `severity-threshold` / `ignore-unfixed` | `""` / `false` | `""` = the nested default (`CRITICAL` for `scan`, `NONE` for `scan-attest`); a failed gate means no stamp |
| `attest-vuln` | `false` | `scan-attest` only: a second `docker-image-attest` job (`mode: vuln`) with the provenance job's key / role / tlog, only after the provenance stamp |
| `tlog`, `rekor-url`, `public-key`, `signing-refs` | `none`, `""`, `""`, `refs/heads/main,refs/heads/develop` | `scan-attest` only, as in `docker-scan-attest.yaml` |
| `keeper-url`, `keeper-repository` | `""` | links into Artifact Keeper in the scan report |
| `tailscale-oauth-client-id`, `tailscale-audience` | `""` | `scan-attest` only; pass `vars.TS_FEDERATED_*` (identifiers, not secrets) |
| outputs | | `scan-status`, `stamped`, `vuln-attested` |

Transparency log of the stamp (`tlog`):

```yaml
      tlog: public                    # PUBLIC repositories only (the signer refuses it on a private one): the stamp's
                                      # repository, workflow and digest go to the public Rekor
      # or
      tlog: private
      rekor-url: https://rekor.example.org   # NO private Rekor is deployed yet — this cannot succeed today
```

**Limits.** The embedded nested jobs ask for less than the permissions this workflow already needs
(`contents: read`, `packages: write`, `id-token: write`, `attestations: read`, `pull-requests: write`), so a caller
that works today needs no new grant. `scan: scan-attest` nests four reusable levels (caller → build → `docker-scan-attest`
→ `docker-image-attest`, GitHub's maximum): a caller that is itself a reusable workflow must use shape (a) or `scan: scan`.
A large Trivy result can exceed a transparency log's entry limit with `attest-vuln` and `tlog: public|private`.

## Sign with the org's key: build → scan → attest

The builder only needs registry credentials. Signing is its own reusable,
[`docker-image-attest.yaml`](../../.github/workflows/docker-image-attest.yaml) (Jira INTEGRATE-29):
cosign `--key hashivault://<org>-ci-images` (Vault Transit — the private key never leaves Vault),
**no transparency log**, a round-trip verification with the exported public key, and an independent
🛡️ verify job with no Vault access. It needs the build's `image_ref` and `build_identity`:

```yaml
permissions: { contents: write, packages: write, id-token: write, attestations: write, artifact-metadata: write, pull-requests: write }
jobs:
  docker:
    uses: ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml@main
    with: { docker-compose-file-name: docker-compose.yaml }   # private repo → attestation-mode auto = none
    secrets: inherit
  scan:
    needs: docker
    uses: ohanalabs-ai/github-platform/.github/workflows/docker-image-security.yaml@main
    with: { image: "${{ needs.docker.outputs.image_ref }}" }
  attest:
    needs: [docker, scan]
    if: github.event_name != 'pull_request'              # docker-scan-attest has the PR switch
    uses: ohanalabs-ai/github-platform/.github/workflows/docker-image-attest.yaml@main
    permissions: { contents: read, packages: write, id-token: write }
    with:
      image: ${{ needs.docker.outputs.image_ref }}
      build-identity: ${{ needs.docker.outputs.build_identity }}
      vault-url: https://vault.platform.planeo.dev
      join-tailscale: true                                     # Vault is tailnet-only
      tailscale-oauth-client-id: ${{ vars.TS_FEDERATED_CLIENT_ID }}   # identifiers, not secrets
      tailscale-audience: ${{ vars.TS_FEDERATED_AUDIENCE }}
      # vault-role / transit-key default to gha-<org>-image-signer / <org>-ci-images
```

**Why the provenance names the BUILD workflow.** The clusters' admission CUE (planeo-infra
`clusters/base/hooks/policy/clusterimagepolicy-<org>.yaml`) asserts `builder.id` =
`docker-multiarch-cicd.yaml@…`. The attest job runs as a different reusable, so its own OIDC
`job_workflow_ref` is never the builder: the build job captures its identity (`build_identity`) and
the attest job **binds** it to its own token — same repository, commit, ref and run — before writing
it into the predicate. A caller cannot feed a foreign identity in. The org-wide Vault role
(`gha-<org>-image-signer`, planeo-infra #399) binds the org's numeric id, the branch and the event,
**not** `job_workflow_ref`, so this reusable is allowed to sign.

**Vendor images** (not built by us — INTEGRATE-31, future): scan → attest with `mode: vuln`
(`vuln-predicate-artifact` + `vuln-predicate-path` from the scan job, `transit-key: <org>-image-scan`,
`cosign-repository` when we cannot push next to the image).

| `docker-image-attest.yaml` input | Default | |
|---|---|---|
| `image` | — | `<registry>/<repo>@sha256:…` (the builder's `image_ref`) |
| `mode` | `provenance` | `provenance` (signature + SLSA v1 + SPDX SBOM) · `vuln` (a scan result) |
| `build-identity` | `""` | the builder's `build_identity` (mode provenance) |
| `vault-url` / `vault-role` / `transit-key` | — / `gha-<owner>-image-signer` / `<owner>-ci-images` | Vault login + key |
| `join-tailscale` + `tailscale-oauth-client-id` + `tailscale-audience` | `false` | secretless tailnet join (org variables `TS_FEDERATED_*`) |
| `signing-refs` | `refs/heads/main,refs/heads/develop` | refs whose push / dispatch runs may sign |
| `sign-pull-requests` | `false` | also sign same-repo `pull_request` runs — `vault-role` / `transit-key` must be the PR pair (`*-pr-images` enforced); `docker-scan-attest` picks it per event and adds `pr-vault-role`, `pr-transit-key`, `pr-public-key` |
| `tlog` + `rekor-url` | `none` / `""` | `none` = no transparency log (today's behaviour) · `public` = the public Rekor, **public repositories only** · `private` = the org's Rekor (`rekor-url`; public Sigstore hosts refused). The vault-transit signer's rules ([`policy.ts`](../../actions/build/signer/vault-transit/policy.ts)), checked before the Vault login |
| `public-key` | `""` | the **pinned** public key (an https URL pinned to a commit SHA, or a path in the caller's repository): a Vault key that is not it refuses before signing; the attest round trip and the 🛡️ verify job verify with it instead of the key exported at sign time |
| outputs | | `signed`, `key-ref`, `public-key-b64`, `builder-id`, `sbom-attested` (the SBOM attestation is verified in both round trips) |

[`docker-scan-attest.yaml`](../../.github/workflows/docker-scan-attest.yaml) passes `tlog`, `rekor-url` and `public-key` through with the same defaults.

## Signing canary — prove an org's chain, or sign any digest

[`vionix-signing-canary.yaml`](../../.github/workflows/vionix-signing-canary.yaml) is the on-demand
end-to-end test of the chain above, and a "sign anything" request:

| mode | what it does | proves |
|---|---|---|
| `image` | builds a throwaway image from the caller's `canary/vionix-signing/` (one `FROM scratch` file) with the **real** builder → scan (report-only) → attest (provenance + SBOM, the org's Transit key, no tlog) → **re-verifies with only the exported public key + the approved-build CUE** | tailnet join (Tailscale OIDC federated identity) → Vault login (`gha-<org>-image-signer`) → Transit signing → admission-equivalent verification, with no Vault and no cluster in the verify step |
| `digest` | signs a canonical statement `{subject{name,digest}, signer{repository,ref,sha,run_id,workflow}, key, signed_at}` with the org's Transit key and verifies it locally with the public half ([`sign-digest`](../../actions/secrets/vault/sign-digest/)) | "sign anything": any `sha256:` (an image, a file, a release) — outputs `statement-b64`, `signature` (`vault:v<N>:…`), `public-key-b64` |

The `📋 summary` job always renders every stage (pass/fail + facts). Signing needs a **branch run on
`main`/`develop` by `workflow_dispatch` or `push`** — what the org-wide Vault role accepts (a
`schedule` run cannot sign, and the builder's ref build does not run on `schedule`, so the canary is
dispatched, not scheduled). Callers live in each org:

| org | caller | dispatch |
|---|---|---|
| ohanalabs-ai | [`vionix-signing-canary-ohanalabs-ai.yaml`](../../.github/workflows/vionix-signing-canary-ohanalabs-ai.yaml) (this repo) | `gh workflow run vionix-signing-canary-ohanalabs-ai.yaml -R ohanalabs-ai/github-platform --ref main` |
| planeodev | `planeodev/planeo-infra` `.github/workflows/vionix-signing-canary.yml` | `gh workflow run vionix-signing-canary.yml -R planeodev/planeo-infra --ref develop` |

Sign a digest: `gh workflow run <caller> -R <repo> --ref <main|develop> -f mode=digest -f subject-digest=sha256:<64 hex> -f subject-name=<what it is>`.

## Build provenance: public vs private repositories

| Caller repo | Mechanism (`attestation-mode: auto`) | Produced in the build job | Consumers verify with |
|---|---|---|---|
| **public** | GitHub Artifact Attestations | `actions/attest-build-provenance` + `attest-sbom`, pushed to GHCR | `gh attestation verify oci://<image>@<digest> --repo <owner/repo> --signer-workflow ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml` |
| **private** | `none` in the build → the org's Vault Transit key in [`docker-image-attest.yaml`](#sign-with-the-orgs-key-build--scan--attest) | `cosign sign` + `cosign attest --type slsaprovenance1` (+ `spdxjson`), no Rekor, builder identity from `build_identity` | `cosign verify --key <org>.pub --insecure-ignore-tlog=true <image>@<digest>` + `cosign verify-attestation --type slsaprovenance1` (what the clusters' policy-controller does) |
| private, `attestation-mode: cosign` (opt-in) | cosign keyless (Sigstore, **public Rekor**) | `cosign sign` + `cosign attest` with this workflow's OIDC identity | `cosign verify --certificate-identity-regexp '^https://github.com/ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml@' --certificate-oidc-issuer https://token.actions.githubusercontent.com <image>@<digest>` |

**Why two mechanisms — and do we need to enable anything at the org?** GitHub Artifact
Attestations on a **private** repository are a **GitHub Enterprise Cloud** feature. There is
no org-level toggle: on a Team/Free org a private repo simply gets `HTTP 404` from the
attestations API — the failure in [ohanalabs-ai/vault-mcp-server run 35250882375](https://github.com/ohanalabs-ai/vault-mcp-server/actions/runs/35250882375/job/105305470285),
while the identical pipeline passes on the public [marcellodesales/mcp-brasil run 35491108003](https://github.com/marcellodesales/mcp-brasil/actions/runs/35491108003).
Nothing to flip at org level; either move to Enterprise Cloud (then set `attestation-mode: github` or `push-attestations: "true"`) or sign with the org's own key in
`docker-image-attest.yaml` (the private-repo default since INTEGRATE-29; keyless cosign stays an explicit opt-in because it publishes to the public Rekor log). Both satisfy the platform rule that
every `ohanalabs-ai` / `planeodev` image carries verifiable provenance; deployers can
`WARN`/fail on images that verify with neither command.

## OCI images without a Dockerfile (`oci-build-cicd.yaml`)

> **Design (proposed):** [`DESIGN-bazel-build-coverage.md`](DESIGN-bazel-build-coverage.md) covers how this workflow builds *any* Bazel repo: image rules, binaries only, a Dockerfile over Bazel output, and library repos. It also specifies the layer writer, whose golden vectors are in [`proof/`](proof/).

[`oci-build-cicd.yaml`](../../.github/workflows/oci-build-cicd.yaml) is this pipeline for images a build system
produces directly as an OCI image layout — Bazel ([rules_oci](https://github.com/bazel-contrib/rules_oci)) today;
Nix and Bazel+Nix are the later phases of [#82](https://github.com/ohanalabs-ai/github-platform/issues/82).
Same jobs, same tag scheme, same outputs and the same `attestation-mode` behaviour as `docker-multiarch-cicd.yaml`,
so the scan / attest / deploy-stamp reusables compose with it unchanged. Only the build differs:

| | `docker-multiarch-cicd.yaml` | `oci-build-cicd.yaml` (`builder: bazel`) |
|---|---|---|
| What the repo provides | a compose service + Dockerfile | a Bazel target (`bazel-image-target`, default `//:image`): an `oci_image` or `oci_image_index` |
| Build | `docker buildx bake` (QEMU for foreign arches) | `bazel build` in `context` (cross-compiled, no Docker daemon, no QEMU) |
| Platforms | `platforms` drives the build | the target declares them (platform transitions); `platforms` is **checked** (missing = fail) |
| Push | buildx | `crane push` of the layout + `crane tag`; digest = the layout's root digest |
| Cache | GHA buildx cache | `actions/cache` of `~/.cache/oci-bazel` (Bazel `--disk_cache` + `--repository_cache` + bazelisk downloads) |
| Labels | `docker/metadata-action` | the target's `labels` (nothing mutates the built image) |

Toolchain: bazelisk `v1.31.0` and crane `v0.22.1` pinned by version + SHA-256 (`actions/oci/tools.ts`); Bazel = the exact
version in `<context>/.bazelversion`, verified by bazelisk against a pinned (or release-published) SHA-256. A committed
`MODULE.bazel.lock` turns on `--lockfile_mode=error`. `builder: nix` / `bazel-nix` fail with an explicit error for now.

```yaml
jobs:
  image:
    name: 📦 bazel image
    uses: ohanalabs-ai/github-platform/.github/workflows/oci-build-cicd.yaml@main
    permissions: { contents: write, packages: write, id-token: write, attestations: write, artifact-metadata: write, pull-requests: write }
    with:
      builder: bazel
      context: bazel                 # the Bazel module root
      bazel-image-target: //:image   # an oci_image_index of linux/amd64 + linux/arm64
      image-name-suffix: bazel       # ghcr.io/<owner>/<repo>/bazel
  scan:
    needs: image
    if: github.event_name == 'pull_request'
    uses: ohanalabs-ai/github-platform/.github/workflows/docker-image-security.yaml@main
    permissions: { contents: read, packages: read, attestations: read, pull-requests: write }
    with:
      image: ${{ needs.image.outputs.image_ref }}
```

For `docker-image-attest.yaml` and `docker-scan-attest.yaml`, pass `signer-workflow: ohanalabs-ai/github-platform/.github/workflows/oci-build-cicd.yaml`
(their default names the Docker builder); Planeo admission (`<org>-approved-build` in planeodev/planeo-infra
`clusters/base/hooks/policy/`) must list that builder too.

**SBOM coverage gate** (`sbom-min-app-packages`, default `1`): every build generates the Syft SBOM (the one it attests
and the scan consumes) and fails when it lists fewer **application** packages (language-ecosystem purls: golang, npm,
pypi, maven, cargo, …) — an image whose own software the scanner cannot see. OS packages (deb/apk/rpm), Nix store paths
and generic binary matches stay in the SBOM and the scan but do not count, so a distroless base cannot mask it. Trigger: rules_go
0.50.1 embeds only the Go version in a binary's build info, so Syft found 0 packages and the scan was green while the Go
1.23 stdlib CVEs went unseen; rules_go 0.65.0 embeds the `path` + build settings Syft needs (`stdlib goX.Y.Z` appears). Example caller: [ohanalabs-ai/bazel-nix-go-service-example](https://github.com/ohanalabs-ai/bazel-nix-go-service-example).
Not carried over: `free-disk-space`, `swap-size-gib`, `docker-review` and the compose inputs.

**`builder: nix`**: `context` is the flake's directory and `nix-image-attr` (default `.#image`) must build an
**uncompressed** Docker image archive (`dockerTools.buildLayeredImage { …; compressor = "none"; }`). A `🧊 nix-image`
matrix job builds it natively per platform (`nix-runner-amd64` = `ubuntu-24.04`, `nix-runner-arm64` =
`ubuntu-24.04-arm`; no emulation), with Nix 2.36.0 from `cachix/install-nix-action` (installer pinned by URL + SHA-256)
and the `/nix/store` cached by `nix-community/cache-nix-action` (GitHub Actions cache, keyed on `flake.lock`). The
event's build job pushes each archive by digest and writes the OCI index with `crane index append`; tags, outputs and
attestations are the same as for Bazel. Example: the `nix/` directory of ohanalabs-ai/bazel-nix-go-service-example.

**`builder: bazel-nix`**: Bazel with Nix toolchains (tweag/rules_nixpkgs). `context` is the Bazel module root that
also holds the `flake.lock` rules_nixpkgs reads; `bazel-image-target` (default `//:image`) is ONE host-platform
`oci_image` (its architecture a `select()` on `@platforms//cpu`). Nix toolchains build for the host only, so a
`🧩 bazel-nix-image` matrix job builds it natively per platform (the `nix-runner-*` runners), with the pinned Nix
installer + store cache of `builder: nix` and the pinned bazelisk/Bazel of `builder: bazel`, in the **untrusted tier**
(`contents`/`packages: read`, no OIDC, a scrubbed Bazel environment, `bazel shutdown`). Each leg hands over its OCI
layout and a `build-<arch>.json` claim; the event's build job re-checks the claim (digest = layout root, platform =
config), pushes each image by digest and writes the index — the same `IMAGES` contract as nix. The Bazel cache is
restored on every event and saved by branch pushes only. Example: `bazel-nix/` of ohanalabs-ai/bazel-nix-go-service-example.

## Provenance note

This is the same reusable workflow already used in production today (e.g. every PR to `vionix-proj/alohomora` produces a preview image, and merges to its default branch produce `:main`/`:main-<sha7>` tags, through this exact pipeline) — this README documents an existing, already-verified workflow under the `products/` convention; it does not change its behavior.
