# actions/helm/chart

The TypeScript modules [`helm-chart-cicd.yaml`](../../../.github/workflows/helm-chart-cicd.yaml) is built from
(product [devsecops-kubernetes](../../../products/devsecops-kubernetes/README.md)). No `action.yaml`: each module
exports `run({ core, exec, github, context })`, takes its inputs from env and is loaded by `actions/github-script`
from the reusable's own commit (`job.workflow_sha`). Node built-ins only.

| Module | Does |
|---|---|
| `lib.ts` | pure core: event → mode, the SemVer version scheme, OCI names, the GitHub package name, Chart.yaml scalars, `helm push` output, the comment body (tested in `lib.test.ts`) |
| `vars.ts` | mode + version + names for one run; the first gate (non-SemVer version, tag ≠ version, bad namespace) |
| `package.ts` | `helm dependency build` (if declared) → `helm lint [--strict]` → `helm package --version` → `helm template` of the `.tgz` |
| `push.ts` | `helm registry login --password-stdin` → (release: refuse an existing version) → `helm push` → `helm pull` round trip, sha256 must match |
| `sign.ts` | attestation-mode `cosign` only: keyless `cosign sign` + `cosign attest --type slsaprovenance1` (predicate = `actions/oci/lib.ts`) |
| `comment.ts` | sticky PR comment + run summary (marker `<!-- helm-chart-meta: <chart> -->`) |
| `delete.ts` | pr-delete: the PR's package `<namespace>/pr/<N>/<chart>`; 404 = nothing to delete |

helm itself comes from [`../../kubernetes/manifest-check/install.ts`](../../kubernetes/manifest-check/install.ts)
(`TOOLS=helm`): one version + SHA-256 pin for the org, asserted by `lib.test.ts`.

## Version scheme

| Event | Version | Repository |
|---|---|---|
| pull_request | `<chartVersion>-pr.<N>.<sha7>` | `oci://<registry>/<namespace>/pr/<N>/<chart>` (deleted on close) |
| push to a branch / workflow_dispatch | `<chartVersion>-<branch>.<sha7>` (`planeo/main` → `planeo-main`) | `oci://<registry>/<namespace>/<chart>` |
| push of tag `<prefix><chartVersion>` | `<chartVersion>` (immutable) | `oci://<registry>/<namespace>/<chart>` |

`<chartVersion>` = Chart.yaml `version`; a version with a pre-release already appends with `.`; an all-digit `<sha7>`
with a leading zero becomes `g<sha7>` (SemVer forbids leading zeros in numeric identifiers). `<namespace>` defaults to
`<owner>/charts`.

```sh
node --test actions/helm/chart/*.test.ts
```
