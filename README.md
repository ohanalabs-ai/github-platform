# github-platform

Reusable GitHub Actions workflows for organization-wide automation. (Formerly
`shared-workflows` — this repo was renamed; update any bookmarked
`vionix-proj/shared-workflows/...` `uses:` references to `vionix-proj/github-platform/...`.)

## Products

Each reusable workflow has its own usage doc under `products/`:

- [`products/devsecops-docker/`](products/devsecops-docker/README.md) — `docker-multiarch-cicd.yaml` · `docker-image-attest.yaml` (sign + attest with the org's Vault Transit key)
- [`products/devsecops-terraform/`](products/devsecops-terraform/README.md) — `terraform-devsecops-workflow.yaml`
- [`products/devsecops-github/`](products/devsecops-github/README.md) — GitHub repo-hygiene workflows (multiple capabilities, one per file under its own `capabilities/`), e.g. `github-team-codeowners-actions.yaml` · `upstream-release-watch.yaml` (scheduled watch of upstream releases against a caller's watch list → summary + one issue per unblocked entry)
- [`products/devsecops-gitops/`](products/devsecops-gitops/README.md) — `gitops-argocd-group.yaml` + `gitops-argocd-gate.yaml`: per-ArgoCD-Application rendered diff (kustomize / render plugin / `helm template` for multi-source apps), live `argocd app diff` verdicts (a no-op cannot merge), sticky PR comments, post-merge validation + GitHub Deployments; built from the composite actions under [`actions/gitops/`](actions/README.md)
- [`products/devsecops-kubernetes/`](products/devsecops-kubernetes/README.md) — `kubernetes-kustomize-devsecops.yaml`: **will these manifests actually run?** — `kustomize build --enable-helm`, kubeconform (Kubernetes + CRD catalog), removed APIs, and **image availability** (manifest + digest + required platform, auth profiles anonymous / ghcr `GITHUB_TOKEN` / GCP); also the `🧪 kustomize check` job of `gitops-argocd-group.yaml`, the pre-condition of the ArgoCD gate; built from [`actions/kubernetes/manifest-check/`](actions/kubernetes/manifest-check/README.md); and `helm-chart-cicd.yaml`: **publish a Helm chart as an attested OCI artifact** (pinned helm, lint + template, SemVer version per PR / branch / tag, push + pull round trip, PR packages deleted on close), built from [`actions/helm/chart/`](actions/helm/chart/README.md)
- [`products/devsecops-artifactkeeper/`](products/devsecops-artifactkeeper/README.md) — `artifact-keeper.yaml` + the product actions `discover` · `plan` · `changes` · `apply` · `ops`: **Artifact Keeper repositories as code** — changed YAML unit files (`<root>/internal/<format>.yaml`, `<root>/customers/<domain>.yaml`, a strict YAML subset) → one `ak admin config plan` job per unit → per scope, the units whose plan has no work are dropped and an addons-style sticky PR comment shows every create and every `field: current → desired` → `🚀 apply` matrices, internal before customers, each unit in the gated Environment; offline validation of Keeper's fields and the naming rule `<format>-<domain>-<level>`; `ops export` seeds unit files from a live instance. Takes `keeper-url` + `KEEPER_TOKEN` only and assumes Keeper is reachable; built from the capability [`actions/build/artifactkeeper`](actions/build/artifactkeeper/)
- [`products/devsecops-scripted/`](products/devsecops-scripted/README.md) — `scripted-phase.yaml`: **preview, then approve, then apply** for a scripted phase (a repo's `workflow_dispatch` that runs a script against a live cluster/Vault): a `🔍 preview` job with no Environment whose read-only output (step summary + artifact + sticky PR comment — a plan manifest rendered like the Terraform plan comment: `N to add, M to change, K to destroy`, one redacted diff per resource) is what the reviewer approves, then a `🚀 apply` job in the gated Environment that re-prints the approved preview and runs the command; built from [`actions/scripted/`](actions/README.md)
- [`products/vionix-cicd/`](products/vionix-cicd/README.md) — `vionix-cicd-setup.yaml` + `vionix-config-stream-setup.yaml`: the **setup job** that resolves tailnet (OIDC federated identity, no secret) + Vault + configuration once and hands every later job ONE encrypted, versioned **context envelope** (`vionix-context` input + `CONFIG_STREAM_KEY` secret); built from [`actions/build/cicd-context`](actions/build/cicd-context/), [`actions/secrets/vault/*`](actions/secrets/vault/), [`actions/network/tailscale/join`](actions/network/tailscale/join/)
- [`products/devsecops-openapi/`](products/devsecops-openapi/README.md) — `devsecops-openapi.yaml`: **is the API contract healthy, and does the generated code match it?** — vacuum lint of each OpenAPI spec, codegen drift (`generate-command` then `git status --porcelain`), oasdiff breaking-change check of the PR base vs head (advisory or enforced), one sticky PR comment; outputs `breaking` / `drift` / `failed`; TypeScript under [`actions/openapi/`](actions/README.md)
- [`products/devsecops-web/`](products/devsecops-web/README.md) — `web-preview-review.yaml`: the **visual LGTM gate** of a per-PR web preview — `🔎 preview ready` waits for the PR's preview image (e.g. `pr/<N>:head-<sha>`), builds a "what to verify visually" checklist from the changed files + a caller rules file (run summary + sticky PR comment), then `👀 visual review` pauses in the caller's Environment (required reviewers; `url` = the preview → "View deployment" on the PR); TypeScript under [`actions/web/`](actions/README.md); and `web-pr-rundown.yaml`: **screenshots + checks of a web PR in the PR itself** — runs the PR image and the base-branch image on localhost, Playwright full-page shots at 390/768/1440, per-section before/after diffs, video/console/link/deny-list checks → one sticky PR comment with the images inline + `rundown.json` for agents
- [`products/devsecops-test/`](products/devsecops-test/README.md) — test results + code coverage for any dockerized test run: [`actions/test/junit-report`](actions/test/junit-report/README.md) (JUnit XML / TAP, incl. Kyverno Chainsaw `JUNIT-*`) and [`actions/test/coverage-report`](actions/test/coverage-report/README.md) (Cobertura / JaCoCo / LCOV / Go) — job summary, sticky PR comment, check run, artifact, outputs; the rewrite of the old `docker-compose-devsecops-test-workflow.yaml`; the reusable [`docker-compose-test.yaml`](.github/workflows/docker-compose-test.yaml) runs a caller's `docker-compose-tests.yaml` phases and reports them
- [`products/devsecops-engram-analyzer/`](products/devsecops-engram-analyzer/README.md) — `engram-analyzer-conformance.yaml`: **does this analyzer image keep contract `engram-analyzer/v1`?** — on the built image by digest: Alpine base (pinned `tag@sha256`), non-root `USER`, absolute exec-form `ENTRYPOINT`, `/engram/analyzer.yaml` + its `manifest-digest` label, busybox staging tools, then the sandboxed contract run (`--network none --read-only --cap-drop ALL --user 65532:65532`, `/repo` and a relocated `REPO_ROOT`, one schema-valid sub-graph, exit 0/1, exit 2 without `REPO_NODE_ID`) or the grpc profile; per-analyzer `enforce`/`report` list; TypeScript under [`actions/engram/analyzer-conformance/`](actions/engram/analyzer-conformance/)

## Authoring rule

How actions, products and callers divide the work (from the PR 94 review, 2026-12-25) — the full specification, binding for every contribution, is [CONTRIBUTING.md](CONTRIBUTING.md): **no network joins, no credential fetches and no `concurrency` inside a reusable workflow or action**; the client job joins, fetches and schedules, then passes a URL and a token):

1. **Capability actions** (`actions/<category>/<name>`) take only their own inputs — a URL, a token, files — and assume
   what they talk to is reachable. They never join a network or read a secret store. Example:
   [`actions/build/artifactkeeper`](actions/build/artifactkeeper/) (`url`, `token`, `args`).
2. **Products** (`products/<name>`: product actions and the reusable workflow) **orchestrate capabilities**. They also
   take inputs only, so they too know nothing of how the service is reached or where its token is stored. Example:
   [`products/devsecops-artifactkeeper`](products/devsecops-artifactkeeper/README.md).
3. **Connectivity and secrets are separate actions**, generic and reusable by any product:
   [`actions/network/tailscale/connect`](actions/network/tailscale/connect/),
   [`actions/secrets/vault/fetch-secrets`](actions/secrets/vault/fetch-secrets/).
4. **The client workflow composes them** for its own needs: in each job that reaches a private service it runs the
   connectivity action, then the secrets action, then the product action with `url` + the token from the env. A
   reusable workflow cannot take steps from its caller, so such a client repeats the product's short job graph; the
   logic stays in the product actions.

All logic is TypeScript loaded by `actions/github-script` (no npm dependencies, no bash or Python logic), with
`*.test.ts` beside it, run by `actions-typescript-selftest` over `actions/` and `products/`.

Composite actions this repo's workflows are built from live under [`actions/`](actions/README.md) (`actions/<category>/<name>/action.yaml`); the older standalone library is `ohanalabs-ai/actions` — see that README for the consolidation target.

## Reusable workflow: `docker-multiarch-cicd`

This workflow preserves the original multi-job Docker pipeline (PR build, PR cleanup, publish-on-merge, and tag release) while exposing top-level environment values as `workflow_call` inputs.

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
    uses: vionix-proj/github-platform/.github/workflows/docker-multiarch-cicd.yaml@main
    with:
      registry: ghcr.io
      target-service: gha-fix
      platforms: linux/amd64,linux/arm64
      docker-compose-file-name: docker-compose.yaml
      dockerhub-registry: docker.io
      dockerhub-namespace: ${{ github.repository_owner }}
      # attestation-mode: auto  # public repo → GitHub attestations, private repo → cosign keyless (see products/devsecops-docker)
    secrets: inherit
```

### Inputs

- `registry` (default: `ghcr.io`)
- `target-service` (default: `gha-fix`)
- `platforms` (default: `linux/amd64,linux/arm64`)
- `docker-compose-file-name` (default: `docker-compose.yaml`)
- `dockerhub-registry` (default: `docker.io`)
- `dockerhub-namespace` (default: `${{ github.repository_owner }}`)
- `attestation-mode` (default: `auto`) — public repo → GitHub attestations, private repo → cosign keyless; `github` / `cosign` / `none` to force
- `push-attestations` (default: `"false"`) — legacy override forcing GitHub attestations
