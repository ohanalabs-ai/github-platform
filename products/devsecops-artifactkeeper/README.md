# devsecops-artifactkeeper

Reusable workflow: [`artifact-keeper.yaml`](../../.github/workflows/artifact-keeper.yaml) — **Artifact Keeper repositories
as code**. A caller keeps one JSON file per unit; every PR plans the units it changed, and the push to the default branch
applies them, each unit in its own job, behind the caller's Environment reviewer. Built from
[`actions/build/artifactkeeper`](../../actions/build/artifactkeeper/) (install the sha256-pinned `ak` CLI, run any `ak`
command) and [`actions/build/artifactkeeper/connect`](../../actions/build/artifactkeeper/connect/) (tailnet + the Keeper
token from Vault).

No Terraform: `ak` plays that role. It needs a URL and a token, it plans (`ak admin config plan`) and applies
(`ak admin config apply`). Keeper is offered to a job the way Vault is: join the tailnet, log in to Vault with a GitHub JWT
role, read the token, hand `url` + `token` to `ak`.

```
🧭 discover ──► 📋 plan (one job per changed unit) ─┬─► 🧮 internal  ──► 🚀 apply internal  (one job per unit with work) ──┐
                                                    └─► 🧮 customers ────────────────────────────────────────────────────┴─► 🚀 apply customers
                                                                                                                             🧾 summary
```

## Units

| file | scope | holds |
|---|---|---|
| `<root>/internal/<format>.json` (`docker.json`, `maven.json`, `npm.json`, `pypi.json`, `nuget.json`, `golang.json`, `generic.json`) | internal | platform-level **remotes** of that format |
| `<root>/customers/<domain>.json` (`planeo.dev.json`, `ohanalabs.ai.json`) | customers | that customer domain's **locals and virtuals** |
| `<root>/schema/` | — | a change here plans every unit |

Each file is `{ "schema_version": 1, "repositories": [ … ] }`, every repository in the exact shape
`ak admin config export` writes (Artifact Keeper backend v1.13.2, `ConfigRepository`). Two fields are ours and are stripped
before Keeper sees them: `renamed_from` (the ops dispatch's rename, a later PR) and `"naming": "legacy"` (a key that
predates the naming rule: its findings are warnings).

**Naming rule** `<format>-<domain>-<level>`, checked offline in `🧭 discover`:

- `format` is the repository's `format`; `level` is its `repo_type` (`local` · `remote` · `virtual`);
- a customer repository's domain is the file's domain, dots → dashes (`docker-planeo-dev-local`, `maven-ohanalabs-ai-virtual`);
- a remote's domain is a label-boundary suffix of its upstream host (`https://repo.maven.apache.org/maven2` →
  `maven-apache-org-remote`; `https://us-docker.pkg.dev` → `docker-us-docker-pkg-dev-remote`);
- a customer virtual's members are remotes or that customer's own locals; `internal/` holds remotes only, `customers/` no remotes;
- a key is defined in one file only.

## What each job does

- **🧭 discover** — changed files (the PR's files; on a push, `before...after`, or the default branch `...` the head for
  another branch; everything on a dispatch) → the units, sorted internal first. Validates every changed unit offline. A
  deleted unit file is reported, never planned: **an import never deletes**.
- **📋 plan** — per unit: connect (tailnet + Vault), write the unit's import document, `ak admin config plan`, upload the
  result as `ak-plan-<scope>-<unit>`. A plan that is not applicable (`ak` exits 7) fails the unit.
- **🧮 internal / 🧮 customers** — read their scope's results, **drop every unit whose plan creates and changes nothing**,
  output the rest as the apply matrix, post one sticky PR comment per scope (`<!-- artifact-keeper:<scope> -->`).
- **🚀 apply internal → 🚀 apply customers** (`mode: apply` only) — per unit with work, in `environment-name`: connect with
  the apply role, `ak admin config apply --yes` (the server re-plans as it applies). Customers wait for internal, because a
  customer virtual's members are internal remotes. A unit that fails stops only itself.
- **🧾 summary** — every job's result and the units with work.

What the config document cannot do (Keeper v1.13.2): delete, rename, or manage groups, permissions, service accounts,
tokens, CI-OIDC mappings or scan settings. Renames and deletes belong to an ops dispatch (preview → gated run → a PR that
records it); the rest to a TypeScript planner over the API. Both are later PRs.

## Usage

```yaml
# planeodev/customers .github/workflows/artifact-keeper.yaml
name: 📦 artifact-keeper
run-name: "📦 artifact-keeper ${{ github.event_name == 'push' && github.ref_name == 'main' && 'apply' || 'plan' }} — ${{ github.ref_name }}"

on:
  pull_request:
    paths: ["artifactkeeper/**"]
  push:
    branches: [main]
    paths: ["artifactkeeper/**"]
  workflow_dispatch:

permissions:
  contents: read
  id-token: write
  pull-requests: write

concurrency:
  group: artifact-keeper-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  keeper:
    uses: ohanalabs-ai/github-platform/.github/workflows/artifact-keeper.yaml@main
    secrets:
      TS_OAUTH_CLIENT_ID: ${{ secrets.TS_OAUTH_CLIENT_ID }}   # explicit: `secrets: inherit` does not cross orgs
      TS_OAUTH_SECRET: ${{ secrets.TS_OAUTH_SECRET }}
    with:
      mode: ${{ github.event_name == 'push' && github.ref_name == 'main' && 'apply' || 'plan' }}
      keeper-url: https://artifactkeeper.platform.planeo.dev
      vault-addr: ${{ vars.VAULT_ADDR }}
      vault-jwt-audience: https://github.com/planeodev
      vault-role-plan: gha-customers-pr
      vault-role-apply: gha-customers-main
      token-vault-path: planeo/data/clouds/aws/eks/platform/artifact-keeper/automation
      environment-name: artifact-keeper-production
```

Inputs worth knowing: `root` (default `artifactkeeper`), `ak-version` (must be pinned in
[`install.ts`](../../actions/build/artifactkeeper/install.ts)), `tailscale-federated-client-id` + `tailscale-audience`
(the secretless join instead of the OAuth secrets; it admits `refs/heads/*` only, so no `pull_request` plans),
`comment`. With `keeper-url` empty the run is **offline**: discover and validate only. Outputs: `units`,
`internal-work`, `customers-work` (JSON arrays).

**Credentials.** The config import is admin-only (`/api/v1/admin/config` sits behind `admin_middleware`), and a CI-OIDC
exchange always makes a non-admin account, so the token at `token-vault-path` is an **admin** API token. Scope its Vault
policy to the plan and apply roles of the one repository that holds the units.

## Self-test

[`artifact-keeper-selftest.yaml`](../../.github/workflows/artifact-keeper-selftest.yaml) runs the reusable offline over
[`tests/artifactkeeper/`](../../tests/artifactkeeper/): four fixture units and their fixture plans
(`plan-fixtures-dir`: no tailnet, no Vault, no Keeper; the apply is simulated). It checks that all four are planned, that
`internal/maven` and `customers/ohanalabs.ai` (no work) are dropped, and that the apply matrices are exactly
`internal/docker` then `customers/planeo.dev`. The TypeScript is unit-tested by `actions-typescript-selftest`
(`actions/build/artifactkeeper/*.test.ts`).
