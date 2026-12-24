# devsecops-kubernetes

**Will these manifests actually run?** A pull request that changes Kubernetes resources is checked
for what a reviewer cannot see in a diff: the rendered objects are valid for the cluster's Kubernetes
version, use no removed API, and **every image they reference exists and has the cluster's
platform**.

| File | Role |
|---|---|
| [`.github/workflows/kubernetes-kustomize-devsecops.yaml`](../../.github/workflows/kubernetes-kustomize-devsecops.yaml) | standalone: `kustomize build --enable-helm` each top-level kustomization under `paths` → kubeconform (Kubernetes + datree CRDs-catalog) → removed APIs → image availability → job summary + sticky PR comment; fails under `policy: enforce` |
| [`gitops-argocd-group.yaml`](../../.github/workflows/gitops-argocd-group.yaml) job `🧪 kustomize check` | the same check on the units the group rendered — **the pre-condition of `🔍 diff` and so of the 🚦 gate** (input `manifest-check`, on by default) |
| [`actions/kubernetes/manifest-check/`](../../actions/kubernetes/manifest-check/README.md) | the TypeScript modules, the policy table and the auth profiles |
| [`.github/workflows/kubernetes-kustomize-selftest.yaml`](../../.github/workflows/kubernetes-kustomize-selftest.yaml) | real-registry end-to-end on `tests/kubernetes/manifest-check/{good,bad}` |
| [`.github/workflows/helm-chart-cicd.yaml`](../../.github/workflows/helm-chart-cicd.yaml) | **publish a Helm chart as an OCI artifact**: pinned helm → lint → package (SemVer per event) → template → push → pull round trip → provenance → outputs ref + digest; PR packages deleted on close ([below](#publish-a-helm-chart-helm-chart-cicdyaml)) |
| [`actions/helm/chart/`](../../actions/helm/chart/README.md) · [`helm-chart-cicd-selftest.yaml`](../../.github/workflows/helm-chart-cicd-selftest.yaml) | its TypeScript modules · end-to-end PR self-test on `tests/helm/fixture-chart` (publishes, verifies, deletes on close) |

## Where it sits relative to the ArgoCD gate

```
PR ─ <group job> (gitops-argocd-group.yaml, mode: diff)
       🧭 discover → 🧩 render <app> → 🧪 kustomize check ──(error)──▶ 🔍 diff skipped → group ❌ → 🚦 gate ❌
                                                         └─(ok/warn)─▶ 🔍 diff <app> → 📋 result → 🚦 gate
```

Repos on [devsecops-gitops](../devsecops-gitops/README.md) inherit it with no caller change. Opt out
per group with `manifest-check: false`; report-only with `manifest-check-policy: warn`. A tree ArgoCD
does not watch (an app repo's `kustomize/`, a demo fork) calls the standalone reusable.

## Example caller (thin)

```yaml
name: 🧪 kustomize
on:
  pull_request:
    paths: ["kustomize/**"]
permissions:
  contents: read
  packages: read        # ghcr.io images visible to this repo's token
  pull-requests: write  # sticky comment
jobs:
  kustomize:
    name: 🧪 kustomize
    uses: ohanalabs-ai/github-platform/.github/workflows/kubernetes-kustomize-devsecops.yaml@main
    with:
      paths: kustomize
      kubernetes-version: "1.35.0"
```

## Inputs (`kubernetes-kustomize-devsecops.yaml`)

| Input | Default | Meaning |
|---|---|---|
| `paths` | `.` | kustomization roots (newline/comma); a dir that is not itself a kustomization is searched for the top-level ones |
| `kubernetes-version` | `1.35.0` | schemas + removed APIs |
| `policy` | `enforce` | `warn` = report only |
| `required-platforms` | `linux/amd64` | every image must provide these |
| `require-digest` · `fail-on-floating` · `fail-on-unverifiable` | `false` | tighten notices/warnings into errors |
| `check-images` | `true` | `false` = build/schema/removed-API only |
| `all-kustomizations` | `false` | build every kustomization, not only top-level ones |
| `kustomize-build-args` | `--enable-helm` | extra build flags |
| `skip-kinds` · `schema-locations` · `kubeconform-strict` | `""` · `""` · `false` | kubeconform tuning |
| `title` · `comment` · `comment-key` | `kustomize` · `true` · title | report + sticky comment |

Secrets (all optional): `GCP_ACCESS_TOKEN` (Artifact Registry / gcr.io), `DOCKERHUB_USERNAME` +
`DOCKERHUB_TOKEN`. Outputs: `errors`, `warnings`.

Group inputs (`gitops-argocd-group.yaml`): `manifest-check` (`true`), `manifest-check-policy`
(`enforce`), `kubernetes-version` (`1.35.0`), `required-platforms` (`linux/amd64`),
`manifest-check-fail-on-unverifiable` (`false`); secret `GCP_ACCESS_TOKEN` (optional).

## Lineage — `ohanalabs-ai/oahana-github` `kubernetes-kustomize-devsecops-workflow.yaml` (vionix)

| Kept | Dropped | Added |
|---|---|---|
| `kustomize build` per kustomization dir, results in a sticky PR comment per run | vionix DinD runner label; `kubectl` v1.22 download (`kubectl kustomize`); yamllint job (kustomize + kubeconform parse strictly); in-workflow `argocd` CLI Project/Application checks (gitops-argocd-group owns ArgoCD); Artifactory + Slack secrets; `HEAD^..HEAD`-only change detection | Helm inflation; kubeconform + CRD catalog; removed APIs per target version; **image availability + platform**; digest/floating-tag policy; policy gate inside the reusable; TypeScript + sha256-pinned tools; self-tests |

## Publish a Helm chart (`helm-chart-cicd.yaml`)

**Why:** a fork that builds its own image (docker-multiarch-cicd) must not depend on an upstream chart registry that
can disappear (planeodev/planeo-infra paperclip-operator, 2026-12-24: `oci://ghcr.io/paperclipinc/charts` gone →
Argo CD ComparisonError). The fork publishes its own chart, attested, next to its image.

```yaml
name: ⎈ helm chart
run-name: ⎈ my-operator chart — ${{ github.event_name }} ${{ github.event.pull_request.number || github.ref_name }}
on:
  pull_request:
    types: [opened, synchronize, reopened, closed]
  push:
    branches: [main]
    tags: ["v*"]
jobs:
  chart:
    name: ⎈ chart
    uses: ohanalabs-ai/github-platform/.github/workflows/helm-chart-cicd.yaml@main
    permissions: { contents: read, packages: write, id-token: write, attestations: write, artifact-metadata: write, pull-requests: write }
    with:
      chart-path: charts/my-operator
```

| Event | Version | Pushed to |
|---|---|---|
| PR | `<chartVersion>-pr.<N>.<sha7>` | `oci://<registry>/<namespace>/pr/<N>/<chart>` — the package is deleted when the PR closes |
| push to a branch / dispatch | `<chartVersion>-<branch>.<sha7>` | `oci://<registry>/<namespace>/<chart>` |
| tag `v<chartVersion>` | `<chartVersion>` (never overwritten) | `oci://<registry>/<namespace>/<chart>` |

Inputs: `chart-path` (required) · `registry` (`ghcr.io`) · `namespace` (`""` = `<owner>/charts`) · `release-tag-prefix`
(`v`) · `lint-strict` (`false`) · `values-files` · `kube-version` · `attestation-mode` (`auto`) · `comment` (`true`) ·
`github-actions-runner` · `github-job-timeout-minutes`.
Outputs: `chart_name`, `chart_version`, `chart_repository`, `chart_ref`, `chart_digest`, `chart_subject`,
`chart_tgz_sha256` (the chart layer — what a vendored copy is checked against), `build_identity`, `builder_id`.

**Provenance** follows docker-multiarch-cicd's `attestation-mode`: a public repo gets a GitHub artifact attestation
pushed next to the chart (`gh attestation verify oci://<chart_subject> --repo <owner/repo> --signer-workflow
ohanalabs-ai/github-platform/.github/workflows/helm-chart-cicd.yaml`); a **private** repo gets none in this job
(GitHub attestations on private repos need Enterprise Cloud) — sign `chart_subject` with the org's Vault key in a
following [`docker-image-attest.yaml`](../../.github/workflows/docker-image-attest.yaml) job (`build-identity:
${{ needs.chart.outputs.build_identity }}`, `sbom: false`, `signer-workflow: ohanalabs-ai/github-platform/.github/workflows/helm-chart-cicd.yaml`;
ref/release builds only — pull requests never sign). `cosign` is an explicit opt-in (public Rekor log).

**Consuming a private chart from Argo CD:** Argo CD's kustomize `--enable-helm` cannot authenticate a helm pull
(`util/kustomize/helmwrapper.go` points HELM_CONFIG_HOME / HELM_DATA_HOME at an empty directory). Vendor the
published version instead (`helm pull … --version <chart_version> --untar` into the kustomization's `chartHome`,
keep the `.tgz` and pin `chart_tgz_sha256` + `chart_digest` next to it; a CI check compares them).
