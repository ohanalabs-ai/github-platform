# devsecops-artifactkeeper

**Artifact Keeper repositories as code.** A caller keeps one YAML file per unit; every PR plans the units it changed
and comments the plan, and the push to the default branch applies them, each unit in its own job, behind the caller's
Environment reviewer. No Terraform: `ak` plays that role. It needs a URL and a token, it plans
(`ak admin config plan`) and applies (`ak admin config apply`).

```
🧭 discover ──► 📋 plan (one job per changed unit) ─┬─► 🧮 changes internal  ──► 🚀 apply internal  (one job per unit with work) ──┐
                                                    └─► 🧮 changes customers ────────────────────────────────────────────────────┴─► 🚀 apply customers
                                                                                                                                     🧾 summary
```

## Layers

| Layer | Where | Knows about | Does not know about |
|---|---|---|---|
| **Capability** | [`actions/build/artifactkeeper`](../../actions/build/artifactkeeper/) — install the sha256-pinned `ak`, run one command | its own inputs (`url`, `token`, `args`) | how Keeper is reached, where the token comes from, units |
| **Product orchestration** | this directory: `discover` · `plan` · `changes` · `apply` · `ops` actions, and the [`artifact-keeper.yaml`](../../.github/workflows/artifact-keeper.yaml) reusable | the capability; units, the naming rule, the report | how Keeper is reached, where the token comes from |
| **Connectivity and secrets** | [`actions/network/tailscale/connect`](../../actions/network/tailscale/connect/), [`actions/secrets/vault/fetch-secrets`](../../actions/secrets/vault/fetch-secrets/) | their network / secret store, its modes and decisions | Keeper |
| **Client** | the caller's workflow | everything above, composed for its own needs | — |

Every product action takes **inputs only** (`url`, `token`, the unit) and assumes Keeper is reachable. It never joins
a network or reads a secret store.

## Units

| file | scope | holds |
|---|---|---|
| `<root>/internal/<format>.yaml` (`docker`, `maven`, `npm`, `pypi`, `nuget`, `go`, `generic`) | internal | platform-level **remotes** of that format |
| `<root>/customers/<domain>.yaml` (`planeo.dev`, `ohanalabs.ai`) | customers | that customer domain's **locals and virtuals** |
| `<root>/schema/` | — | a change here plans every unit |

`.yml` is accepted too (the same unit as both is an error).

```yaml
schema_version: 1
repositories:
  - key: docker-docker-io-remote
    renamed_from: docker-io-remote     # ours: one PR only; the ops dispatch performs the rename
    name: docker-docker-io-remote
    format: docker
    repo_type: remote
    visibility: private
    upstream_url: https://registry-1.docker.io
```

**A strict YAML subset** ([`lib/yaml.ts`](lib/yaml.ts), our own TypeScript, no npm dependency): block mappings, block
sequences, plain / `'single'` / `"double"` quoted scalars, comments, `[]` and `{}`, `true` `false` `null` `~`,
integers. Anchors, aliases, tags, `---` / `...`, block scalars (`|` `>`), flow collections with content, duplicate
keys and inconsistent indentation are rejected with `<file>:<line>: <reason>`, so a file means exactly one thing. The
plan action hands `ak` the JSON it requires (`ak admin config plan` reads JSON only).

**Fields.** Every repository is the shape `ak admin config export` writes (backend v1.13.2 `ConfigRepository`, which
has `deny_unknown_fields`): `key`, `name`, `format`, `repo_type`, `visibility` are required; the optional ones are
listed in [`lib/document.ts`](lib/document.ts) (`OPTIONAL_FIELDS`). Any other field fails `🧭 discover`, naming the file
and the key. The top level is `schema_version` (1), optional `exported_at` / `producer`, and `repositories`. Two fields
are ours and are stripped before Keeper sees the document: `renamed_from` and `naming: legacy` (a key that predates the
naming rule: its findings are warnings).

**Naming rule** `<format>-<domain>-<level>`, checked offline in `🧭 discover`:

- `format` is the repository's `format`; `level` is its `repo_type` (`local` · `remote` · `virtual`);
- a customer repository's domain is the file's domain, dots → dashes (`docker-planeo-dev-local`, `maven-ohanalabs-ai-virtual`);
- a remote's domain is a label-boundary suffix of its upstream host (`https://repo.maven.apache.org/maven2` →
  `maven-apache-org-remote`; `https://us-docker.pkg.dev` → `docker-us-docker-pkg-dev-remote`);
- a customer virtual's members are remotes or that customer's own locals; `internal/` holds remotes only, `customers/` no remotes;
- a key is defined in one file only.

## Actions

Each is a composite whose logic is TypeScript in [`lib/`](lib/) loaded by `actions/github-script` (tests beside it,
run by `actions-typescript-selftest`). Every one writes a run summary.

| Action | Inputs | Outputs | Does |
|---|---|---|---|
| [`discover`](discover/) | `root`, `changed-files`, `github-token` | `units` (`[{scope, unit, file}]`), `count`, `has-units` | changed files (the PR's files; on a push `before...after`, or the default branch `...` the head for another branch; everything on a dispatch) → the units, internal first; validates them offline. A deleted unit file is reported, never planned: **an import never deletes**. |
| [`plan`](plan/) | `url`, `token`, `scope`, `unit`, `file`, `out-dir`, `plan-fixtures-dir`, `ak-version` | `mode`, `has-work`, `applicable`, `result-file` | YAML → import document → `ak admin config plan` → `ak admin config export --repositories <the keys it changes>` (the plan names changed fields only; the export gives their current values) → `<out-dir>/<scope>__<unit>.json` + `.md`. Not applicable (`ak` exits 7) fails the unit. |
| [`changes`](changes/) | `scope`, `results-dir`, `mode`, `comment`, `run-url`, `github-token` | `matrix`, `count`, `has-work` | drops every unit whose plan creates and changes nothing; the rest is the apply matrix; posts / updates the scope's sticky PR comment |
| [`apply`](apply/) | `url`, `token`, `scope`, `unit`, `file`, `out-dir`, `plan-fixtures-dir`, `ak-version` | `mode`, `has-work`, `exit-code` | re-plans, then `ak admin config apply --yes` when the re-plan has work; simulated with fixtures |
| [`ops`](ops/) | `op`, `url`, `token`, `repositories`, `out-dir`, `customer-domains`, `export-file`, `ak-version` | `files`, `unplaced` | `op: export` — the live repositories → one YAML unit file per unit (below). `rename` / `delete` are a later change. |

Modes of `plan` / `apply`: `url` set → **live**; `plan-fixtures-dir` set → **fixtures** (reads
`<dir>/<scope>/<unit>.plan.json` and the optional `.export.json`; no Keeper call); neither → **offline** (validated,
not planned).

**How a product action runs the capability.** A composite cannot `uses:` a path relative to itself, and `uses:` takes
no expressions. So the product actions load the capability's `install.ts` and `run.ts` from
`${{ github.action_path }}/../../../actions/build/artifactkeeper` (the relative-import pattern this repo's actions use
for a sibling `../lib`). The platform can then be checked out at any path, as long as `actions/build/artifactkeeper`
and `products/devsecops-artifactkeeper` both are (the reusable sparse-checks out both, at its own commit, into
`.artifactkeeper-platform`).

### The report

Per scope, the addons' shape ([`actions/gitops/group-report`](../../actions/gitops/group-report/)):

```
## 📦 Artifact Keeper plan: `internal` — 2 unit(s)
| Unit | file | repositories | **expected change** (create · update · unchanged) | plan | run |
| `docker` | `artifactkeeper/internal/docker.yaml` | 2 (2 remote) | 🆕 1 to create · ✏️ 1 to change · 0 unchanged | 📋 planned — applies when this merges | run |
| `maven`  | `artifactkeeper/internal/maven.yaml`  | 2 (2 remote) | 📝 no change (2 unchanged) | 📋 planned | run |
<details><summary>📦 <code>docker</code> — plan</summary> … every key to create (format · type · upstream / members),
every change `field`: current → desired, missing secrets, errors, keys not in this document … </details>
<!-- artifact-keeper-internal -->
```

Verdicts: `🆕 n to create`, `✏️ n to change`, `📝 no change`, `❌ not applicable` (with the errors),
`🧪 simulated (fixtures)`. Values of `upstream_url_credentials`, `upstream_auth`, `egress_proxy`, and any value holding
a `secret_ref`, are never printed. The sticky comment's marker is `<!-- artifact-keeper-<scope> -->`.

### ops export: seeding a units repository from the live instance

```yaml
- uses: ./.artifactkeeper-platform/products/devsecops-artifactkeeper/ops
  with:
    op: export
    url: ${{ vars.KEEPER_URL }}
    token: ${{ env.AK_TOKEN }}
    customer-domains: planeo.dev ohanalabs.ai
    out-dir: artifactkeeper
```

Remotes go to `internal/<format>.yaml`; locals and virtuals to `customers/<domain>.yaml` by the key's domain (one of
`customer-domains`, else a two-label domain such as `planeo-dev` → `planeo.dev`). Keys that fit neither are listed in
the summary for a human to place. A placed repository whose key breaks the naming rule is marked `naming: legacy`, so
the seeded files pass `discover` and the first plan is empty. The writer emits exactly the subset the parser reads
(`parse(stringify(x))` deep-equals `x`, tested).

## Callers

### 1. A Keeper the runner can reach: the reusable

```yaml
jobs:
  keeper:
    uses: ohanalabs-ai/github-platform/.github/workflows/artifact-keeper.yaml@main
    secrets:
      KEEPER_TOKEN: ${{ secrets.KEEPER_TOKEN }}   # explicit: `secrets: inherit` does not cross orgs
    with:
      mode: ${{ github.event_name == 'push' && github.ref_name == 'main' && 'apply' || 'plan' }}
      keeper-url: https://artifactkeeper.example.com
      environment-name: artifact-keeper-production
```

Inputs: `mode` (`plan` | `apply`), `root` (default `artifactkeeper`), `keeper-url` (empty → offline),
`environment-name`, `ak-version`, `changed-files`, `plan-fixtures-dir`, `comment`. Secret: `KEEPER_TOKEN`. Outputs:
`units`, `internal-work`, `customers-work` (JSON arrays). Permissions: `contents: read`, `pull-requests: write`.

### 2. A Keeper on a private network: a client workflow

A reusable workflow cannot take steps from its caller, and every matrix job is a fresh runner. So a caller whose Keeper
is only reachable over a private network repeats the short job graph in its own workflow, and each Keeper job runs
three steps: **connect → fetch the token → the product action**. The graph is wiring only; the logic stays in the
product actions. Example (`planeodev/customers`, Keeper and Vault on the tailnet):

```yaml
name: 📦 artifact-keeper
run-name: "📦 artifact-keeper ${{ github.event_name == 'push' && 'apply' || 'plan' }} — ${{ github.ref_name }}"
on:
  pull_request: { paths: ["artifactkeeper/**"] }
  push: { branches: [main], paths: ["artifactkeeper/**"] }
permissions: { contents: read, id-token: write, pull-requests: write }
env:
  KEEPER_URL: https://artifactkeeper.platform.planeo.dev
jobs:
  discover:
    runs-on: ubuntu-latest
    outputs: { units: "${{ steps.d.outputs.units }}", has-units: "${{ steps.d.outputs.has-units }}" }
    steps:
      - uses: actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5 # v4.3.1
      - uses: actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5 # v4.3.1
        with: { repository: ohanalabs-ai/github-platform, ref: <pinned sha>, path: .artifactkeeper-platform }
      - id: d
        uses: ./.artifactkeeper-platform/products/devsecops-artifactkeeper/discover
  plan:
    needs: discover
    if: needs.discover.outputs.has-units == 'true'
    runs-on: ubuntu-latest
    strategy: { fail-fast: false, matrix: { include: "${{ fromJson(needs.discover.outputs.units) }}" } }
    steps:
      - uses: actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5 # v4.3.1
      - uses: actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5 # v4.3.1
        with: { repository: ohanalabs-ai/github-platform, ref: <pinned sha>, path: .artifactkeeper-platform }
      - uses: ./.artifactkeeper-platform/actions/network/tailscale/connect        # 1. reach the tailnet
        with:
          oauth-client-id: ${{ secrets.TS_OAUTH_CLIENT_ID }}                      # pull_request runs: OAuth
          oauth-secret: ${{ secrets.TS_OAUTH_SECRET }}
          federated-client-id: ${{ vars.TS_FEDERATED_CLIENT_ID }}                 # push runs: federated identity
          audience: ${{ vars.TS_FEDERATED_AUDIENCE }}
      - uses: ./.artifactkeeper-platform/actions/secrets/vault/fetch-secrets      # 2. the token → env AK_TOKEN
        with:
          url: ${{ vars.VAULT_ADDR }}
          role: ${{ github.event_name == 'push' && 'gha-customers-main' || 'gha-customers-pr' }}
          audience: https://github.com/planeodev
          secrets: |
            planeo/data/clouds/aws/eks/platform/artifact-keeper/automation api_token | AK_TOKEN ;
      - id: plan                                                                  # 3. the product action
        uses: ./.artifactkeeper-platform/products/devsecops-artifactkeeper/plan
        with:
          url: ${{ env.KEEPER_URL }}
          token: ${{ env.AK_TOKEN }}
          scope: ${{ matrix.scope }}
          unit: ${{ matrix.unit }}
          file: ${{ matrix.file }}
          out-dir: ${{ runner.temp }}/ak-result
      - uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        if: always()
        with: { name: "ak-plan-${{ matrix.scope }}-${{ matrix.unit }}", path: "${{ runner.temp }}/ak-result" }
  # changes-internal / changes-customers: download ak-plan-<scope>-*, then products/devsecops-artifactkeeper/changes
  #   (no Keeper call: no connect, no token).
  # apply-internal → apply-customers (push to main only, environment: artifact-keeper-production): the same three
  #   steps as plan, with the apply role, then products/devsecops-artifactkeeper/apply.
```

When the runners move inside the network (private runners), the `connect` step drops out of the client workflow and
nothing else changes.

**Credentials.** The config import is admin-only (`/api/v1/admin/config` sits behind `admin_middleware`), and a CI-OIDC
exchange always makes a non-admin account, so the token is an **admin** API token. Scope whatever stores it to the plan
and apply identities of the one repository that holds the units.

What the config document cannot do (Keeper v1.13.2): delete, rename, or manage groups, permissions, service accounts,
tokens, CI-OIDC mappings or scan settings. Renames and deletes belong to `ops` (`rename` / `delete`: preview → gated
run → a PR that records it), a later change.

## Build records: the `record-run` action, in the caller's last job

Not part of the repositories-as-code graph above: a composite action a build workflow runs in its **last** job to
record the whole run as one Keeper build (status success / failed / cancelled, every job with its conclusion and link,
and optionally the image, SBOM, attestations and scan counts in `build-record.v1` metadata). Like every product here it
takes `keeper-url` + `keeper-token` only: the caller's job reaches the network and fetches the token first, in the same
job, exactly as in [the client workflow above](#2-a-keeper-on-a-private-network-a-client-workflow). Built from
[`actions/build/artifactkeeper/build/{create,artifacts-add,update}`](../../actions/build/artifactkeeper/build/README.md)
on the same capability.

```yaml
build-record:
  needs: [docker, scan, scan-attest]
  if: ${{ always() }}
  runs-on: ubuntu-latest
  permissions: { id-token: write, actions: read, contents: read }
  steps:
    - uses: ohanalabs-ai/github-platform/actions/network/tailscale/join@main      # the caller's network
      with: { oauth-client-id: "${{ vars.TS_FEDERATED_CLIENT_ID }}", audience: "${{ vars.TS_FEDERATED_AUDIENCE }}" }
    - uses: ohanalabs-ai/github-platform/actions/secrets/vault/fetch-secrets@main  # the caller's token → env AK_TOKEN
      with: { url: "${{ vars.VAULT_ADDR }}", role: <role>, audience: "https://github.com/<owner>", secrets: "<kv path> api_token | AK_TOKEN ;" }
    - uses: ohanalabs-ai/github-platform/actions/build/artifactkeeper/build/record-run@main
      with: { keeper-url: https://keeper.example.com, keeper-token: "${{ env.AK_TOKEN }}", needs-json: "${{ toJSON(needs) }}" }
```

A job of the caller's own workflow, not a reusable: it needs `actions: read` (only this job asks for it), and the
network join and the token must live in the job that calls Keeper. Details, inputs, the status mapping and the limits:
[the README](../../actions/build/artifactkeeper/build/README.md).

## Self-test

[`artifact-keeper-selftest.yaml`](../../.github/workflows/artifact-keeper-selftest.yaml) runs the reusable offline over
[`tests/artifactkeeper/`](../../tests/artifactkeeper/): four YAML fixture units and their fixture plans
(`plan-fixtures-dir`; no Keeper; the apply is simulated). Its inputs are spelled out at the top of the file, with how
to point it at a real Keeper. It checks that all four are planned, that `internal/maven` and `customers/ohanalabs.ai`
(no work) are dropped, and that the apply matrices are exactly `internal/docker` then `customers/planeo.dev`.
