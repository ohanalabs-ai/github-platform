# 🔏 build/signer/vault-transit

The **one** Vault Transit signing primitive (owner decision 1, 2026-12-26; Jira INTEGRATE-268). It signs
images and OCI Helm charts (cosign), binaries (cosign blob) and any digest (a statement). It then verifies the
signature with a pinned public key and revokes its Vault token in the same step.

The signer **does its own Vault login** (GitHub OIDC → Vault JWT role). This is a deliberate exception to the
[authoring rule](../../../../README.md#authoring-rule), which says a capability never reads a secret store. The
exception holds because signing is itself a Vault operation, and the token never leaves the step. The caller
still provides connectivity, for example [`network/tailscale/connect`](../../../network/tailscale/connect/) for a
tailnet-only Vault, and the registry login for `mode: cosign`.

```yaml
permissions: { contents: read, id-token: write, packages: write } # + attestations: read for gh provenance
steps:
  - uses: ./.platform/actions/build/signer/vault-transit
    with:
      mode: cosign
      subject: ghcr.io/planeodev/vote@sha256:…        # by digest, never a tag
      vault-url: https://vault.platform.planeo.dev
      vault-role: gha-planeodev-image-signer
      vault-jwt-audience: https://vault.platform.planeo.dev/planeodev
      tlog: public                                     # public repositories only
      public-key: .github/keys/planeodev-ci-images.pub # pinned, committed in git
      attest-predicates: spdxjson=${{ runner.temp }}/sbom.spdx.json  # never provenance (refused)
```

| Mode | Subject | What happens | Verify |
|---|---|---|---|
| `digest` | `sha256:<64 hex>` + `subject-name` | a canonical statement `https://vionix.dev/digest-signature/v1`, the same format as `secrets/vault/sign-digest` (`lib/sign-digest.ts`), is signed by Transit (`transit/sign/<key>/sha2-256`); no cosign is involved | `node:crypto` with the public key; outputs `statement-b64` + `signature` |
| `blob` | a file path | `cosign sign-blob --key hashivault://<key> --bundle <RUNNER_TEMP>/…` | `cosign verify-blob --key <pub> --bundle …` |
| `cosign` | `<ref>@sha256:…` (an `oci://` prefix is dropped) | `cosign sign`, plus `cosign attest --type <t> --predicate <f>` for each `attest-predicates` entry | `cosign verify` (+ `verify-attestation --type <t>`) |

Inputs: `mode`, `subject`, `subject-name`, `vault-url`, `vault-auth-path` (default `github-jwt`), `vault-role`,
`vault-jwt-audience`, `vault-ca-cert` (raw or base64 PEM), `transit-path` (default `transit`), `transit-key`
(default `<owner>-ci-images`; the allow-list is below), `tlog` (`none` | `public` | `private`, default `none`), `rekor-url`, `public-key`
(file path, or an https URL pinned to a 40-hex commit SHA), `attest-predicates`, `signing-refs` (default `main,develop`).
Outputs: `signature`, `key-version`, `public-key-b64`, `verified`, `tlog-index`, `bundle-path`, `statement-b64`.

## The reusable: `vault-transit-sign.yaml`

[`.github/workflows/vault-transit-sign.yaml`](../../../../.github/workflows/vault-transit-sign.yaml)
(`workflow_call`) wraps this action for callers. It has three jobs:

```yaml
jobs:
  sign:
    # the sign job's own permissions; a caller must grant every permission a called job asks for, or the run
    # fails at startup
    permissions: { contents: read, id-token: write, packages: write, attestations: read }
    uses: ohanalabs-ai/github-platform/.github/workflows/vault-transit-sign.yaml@main
    with:
      mode: cosign
      subject: ${{ needs.build.outputs.image_ref }}
      vault-url: https://vault.platform.planeo.dev
      vault-role: gha-${{ github.repository_owner }}-image-signer
```

`attestations: read` is there for mode manual's `provenance: github` (`gh attestation verify`); the sign job
asks for it in every mode, so every caller grants it.


- **🧭 plan** (`plan.ts`) decides before anything else runs.
  - On `pull_request` or `pull_request_target` it does **not** sign and does not fail; it writes a summary.
  - CI modes (`cosign`, `blob`, `digest`) use `<owner>-ci-images`, or `<owner>-mirror-images` when
    `transit-key` says so. Any other key, a `*-manual-sign` key included, is refused.
  - `mode: manual` needs `workflow_dispatch` and always signs with `<owner>-manual-sign`.
- **🔏 sign**: an optional tailnet join, the registry login (cosign), the subject artifact (blob), then this
  action (in mode manual it runs the provenance check first, in the same Vault login), then the bundle uploaded
  as an artifact (blob).
- **📋 summary** runs `if: always()`.

**`mode: manual`** implements owner decision 3, sign on demand, addons style. The caller repository dispatches
it for an artifact our builder made. After the Vault login and before anything is signed, the signer
(`sign.ts` → `provenance.ts`) refuses to go on unless the subject carries the builder's provenance, checked one
of two ways:

- `provenance: cosign` (an image): `cosign verify-attestation --type slsaprovenance1` with the public key of
  `<owner>-ci-images` and the org's approved-build CUE, the same one admission uses (`docker/attest/policy.ts`
  `admissionCue`). The key is **not** a caller input: the signer reads `transit/keys/<owner>-ci-images` (latest
  version, PEM) from Vault in the same login.
- `provenance: github`: `gh attestation verify --owner <org> --signer-workflow <builder>`, with the job's
  `GITHUB_TOKEN` in the env of that `gh` call only.

The builder is an **allow-list** (`policy.ts` `BUILDER_WORKFLOWS`):
`ohanalabs-ai/github-platform/.github/workflows/{docker-multiarch-cicd,oci-build-cicd,helm-chart-cicd}.yaml`.
The `signer-workflows` input may narrow it, never widen it; any other entry is refused before the Vault login.
Each allowed builder is tried in turn.

Only then does it sign, with `<owner>-manual-sign` (Review Focus 1: that key must never satisfy the cluster's
"built by CI" authority).

The composite refuses any `*-manual-sign` key unless the env `VAULT_TRANSIT_SIGN_REUSABLE=manual` is set, which
`vault-transit-sign.yaml` sets on its signer step in mode manual only. **That guard is defence in depth, and it
is spoofable**: any workflow can set an env var before calling the composite. The real control is Vault-side:
the role `gha-<owner>-manual-signer` is bound to the reusable's `job_workflow_ref` (next section).

## Vault roles this needs

These roles live in planeo-infra; this repository does not create them.

**`gha-<owner>-manual-signer`** (mode manual):

```hcl
bound_claims_type = "glob"
bound_claims = {
  repository_owner = "<owner>"
  job_workflow_ref = "ohanalabs-ai/github-platform/.github/workflows/vault-transit-sign.yaml@refs/heads/main"
  event_name       = "workflow_dispatch"
}
# policy
path "transit/sign/<owner>-manual-sign"   { capabilities = ["update"] }
path "transit/sign/<owner>-manual-sign/*" { capabilities = ["update"] }
path "transit/keys/<owner>-manual-sign"   { capabilities = ["read"] }
path "transit/keys/<owner>-ci-images"     { capabilities = ["read"] }  # the provenance check, see below
```

Pending in planeo-infra: the `read` grant on `transit/keys/<owner>-ci-images` for this role. Without it the
provenance check fails closed (HTTP 403 on the key read) and nothing is signed.

**`gha-<owner>-image-signer`** (CI modes). Today it is bound only to the org, the refs and the event. A later
planeo-infra change should also bind it to the reusables that may sign with the CI key, so that a caller's own
inline step cannot use the role:

```hcl
bound_claims_type = "glob"
bound_claims = {
  repository_owner = "<owner>"
  ref              = ["refs/heads/main", "refs/heads/develop"]
  event_name       = ["push", "workflow_dispatch"]
  job_workflow_ref = [
    "ohanalabs-ai/github-platform/.github/workflows/vault-transit-sign.yaml@refs/heads/main",
    "ohanalabs-ai/github-platform/.github/workflows/docker-image-attest.yaml@refs/heads/main",
  ]
}
```

A list value matches any of its entries. Check it against the planeo-infra role definitions before applying it.


**Self-test:** [`.github/workflows/vault-selftest.yaml`](../../../../.github/workflows/vault-selftest.yaml) runs
against a dev-mode Vault service container with real GitHub OIDC tokens. It covers:

- digest and blob signing, verified with a pinned key;
- this composite on a push to main, or on `workflow_dispatch` from any branch (`signing-refs` = that ref);
  on `pull_request` it is skipped and the summary says so, the check asserts it only when it had to run;
- a CAS rotation through `rotate-secret`;
- a confused-deputy refusal;
- the `tlog: public` refusal for a simulated private repository, before any Vault call.

## Policy (`policy.ts`, pure, tested)

The signer runs `decide()` **before any Vault call**: before the OIDC token is requested, and before the pinned
key is loaded. It refuses, and fails the step, in these cases:

- The event is `pull_request` or `pull_request_target`, or any event other than `push` or `workflow_dispatch`.
- `github.ref` is not in `signing-refs`. Refs match exactly; a bare name means `refs/heads/<name>`. A wildcard
  (`*`, `refs/*`, `release/*`) or an empty entry is refused, because `signing-refs` is caller input and may only
  narrow the rule. The Vault role's bound claims remain the real gate.
- `tlog: public` is requested on a repository whose `github.event.repository.visibility` is not `public`.
  Private, internal and unknown visibilities are all refused, because the subject names and digests would
  otherwise be published to the public Rekor.
- `tlog: private` has no `rekor-url`, or a `rekor-url` that is not `https://`, carries credentials, a query or a
  fragment, or names a public Sigstore log (`*.sigstore.dev`, `*.sigstage.dev`). A `rekor-url` given with
  `tlog: none` or `tlog: public` is also refused.
- `tlog` is `public` or `private` and `cosign version --json` gives no usable version: the flag set depends on
  it, so the signer refuses before the Vault login.
- `tlog` is anything other than `none` in `mode: digest`.

Also before any Vault call (`parseInputs`), it refuses on **key confusion**:

- A key outside the per-mode allow-list (`decideKey`). CI modes (`cosign`, `blob`, `digest`) accept
  `<owner>-ci-images` or `<owner>-mirror-images` only. Mode manual accepts `<owner>-manual-sign` only. Anything
  else is refused, so a caller cannot point the signer at another key its role happens to reach.
- A provenance predicate type in `attest-predicates` (`predicateTypeProblem`): `slsaprovenance`,
  `slsaprovenance02`, `slsaprovenance1`, or an `https://slsa.dev/provenance/…` URI. Provenance comes only from
  [`docker/attest`](../../../docker/attest/), the builder's own record. Otherwise any caller with the role could
  attest a provenance it wrote itself with the CI key, and admission would read it as "built by CI".

After reading `transit/keys/<key>`, and before anything is signed, the signer also refuses:

- A key with `exportable` or `allow_plaintext_backup` set to true.
- A key type that cannot sign.
- A pinned `public-key` that is not the key's latest version. Failing here means no signature is left behind
  that the verifier would reject.

`decide`, `signFlags`, `verifyFlags`, `cosignMajor` and `tlogLink` are exported so that
[`docker/attest`](../../../docker/attest/) can share these rules. For `tlog: none`, the cosign v3 flags are
byte-identical to attest's today: `--use-signing-config=false --tlog-upload=false --new-bundle-format=false`.
`tlog: public` uses cosign's default Rekor, with no `--rekor-url`. `tlog: private` adds `--rekor-url <url>`.

## Secrets

- `loginFromEnv` (`secrets/vault/lib/client.ts`) passes the GitHub JWT and the Vault client token to
  `core.setSecret` before any log line.
- cosign's child env is an **allow-list**: `PATH`, `HOME`, `TMPDIR`, `DOCKER_CONFIG`, the proxy variables,
  `SIGSTORE_*` and `COSIGN_*` (except `COSIGN_PASSWORD`). Nothing else from the runner passes, so no
  `INPUT_*` (github-script's token), `ACTIONS_*`, `GITHUB_TOKEN` or a caller's `VAULT_*`.
- The token reaches cosign **only** through that env for the sign and attest `exec` calls, as `VAULT_TOKEN`
  alongside `VAULT_ADDR`, `TRANSIT_SECRET_ENGINE_PATH`, `VAULT_NAMESPACE` and `VAULT_CACERT`. It never goes on
  argv, and is never passed to `exportVariable`.
- cosign's stderr goes to the (masked) step log only, never to the run summary.
- The verify calls get no token at all.
- `revoke-self` runs in `finally`, including when the Transit sign or cosign fails.

## Verification and trust

Set `public-key` to the PEM committed in git: a path in the checkout, or an https URL that names a commit by
its 40-hex SHA (a branch or tag URL is refused, because what it serves can change after review). The signer verifies with that key, so a signature from any other
key fails the step. Without `public-key`, it verifies with the public key Vault returns. That proves the round
trip, but not which key signed, so the run summary carries a "not pinned" warning.

## `secrets/vault/sign-digest` is superseded

[`secrets/vault/sign-digest`](../../../secrets/vault/sign-digest/action.yaml) still works unchanged. It needs a
prior `hashicorp/vault-action` login, and its inputs and outputs are what
[`vionix-signing-canary.yaml`](../../../../.github/workflows/vionix-signing-canary.yaml) uses. This signer's
`mode: digest` produces the same statement format, and the two share the functions in `lib/sign-digest.ts`.
Once callers have moved to the signer, `sign-digest` will be removed (INTEGRATE-266). Do not add new callers
to it.

## Not verified here

The tests use a fake Vault and a fake cosign. These parts have not been run against a real Vault or a real
cosign:

- The cosign v3 flag combinations for `tlog: public` and `tlog: private`. Only `none` was proven, by attest's
  canary.
- Verifying against a private Rekor. `cosign verify --rekor-url` also needs that Rekor's public key
  (`SIGSTORE_REKOR_PUBLIC_KEY` or a trusted root), and this action does not provide it yet.
- `mode: digest` with RSA or Ed25519 keys. Transit RSA defaults to PSS, while `verifyStatement` checks
  ECDSA/PKCS#1 v1.5 over SHA-256, so such a key would fail verification. Use the org's ECDSA keys.

Mode manual (`vault-transit-sign.yaml`, `provenance.ts`, the CI key read for the provenance check) has only run
against the fake Vault and fake cosign/gh of `sign.test.ts`.

The end-to-end check is `vault-selftest.yaml`.

Tests: `node --test actions/build/signer/vault-transit/*.test.ts`.
