# 🔏 build/signer/vault-transit

The **one** Vault Transit signing primitive (owner decision 1, 2026-12-26; Jira INTEGRATE-268). It signs
images and OCI Helm charts (cosign), binaries (cosign blob) and any digest (a statement). It then verifies the
signature with a pinned public key and revokes its Vault token in the same step.

The signer **does its own Vault login** (GitHub OIDC → Vault JWT role). This is a deliberate exception to the
[authoring rule](../../../README.md#authoring-rule), which says a capability never reads a secret store. The
exception holds because signing is itself a Vault operation, and the token never leaves the step. The caller
still provides connectivity, for example [`network/tailscale/connect`](../../network/tailscale/connect/) for a
tailnet-only Vault, and the registry login for `mode: cosign`.

```yaml
permissions: { contents: read, id-token: write, packages: write }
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
      attest-predicates: slsaprovenance1=${{ runner.temp }}/provenance.json
```

| Mode | Subject | What happens | Verify |
|---|---|---|---|
| `digest` | `sha256:<64 hex>` + `subject-name` | a canonical statement `https://vionix.dev/digest-signature/v1`, the same format as `secrets/vault/sign-digest` (`lib/sign-digest.ts`), is signed by Transit (`transit/sign/<key>/sha2-256`); no cosign is involved | `node:crypto` with the public key; outputs `statement-b64` + `signature` |
| `blob` | a file path | `cosign sign-blob --key hashivault://<key> --bundle <RUNNER_TEMP>/…` | `cosign verify-blob --key <pub> --bundle …` |
| `cosign` | `<ref>@sha256:…` (an `oci://` prefix is dropped) | `cosign sign`, plus `cosign attest --type <t> --predicate <f>` for each `attest-predicates` entry | `cosign verify` (+ `verify-attestation --type <t>`) |

Inputs: `mode`, `subject`, `subject-name`, `vault-url`, `vault-auth-path` (default `github-jwt`), `vault-role`,
`vault-jwt-audience`, `vault-ca-cert` (raw or base64 PEM), `transit-path` (default `transit`), `transit-key`
(default `<owner>-ci-images`), `tlog` (`none` | `public` | `private`, default `none`), `rekor-url`, `public-key`
(file path or https URL), `attest-predicates`, `signing-refs` (default `main,develop`).
Outputs: `signature`, `key-version`, `public-key-b64`, `verified`, `tlog-index`, `bundle-path`, `statement-b64`.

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

After reading `transit/keys/<key>`, and before anything is signed, the signer also refuses:

- A key with `exportable` or `allow_plaintext_backup` set to true.
- A key type that cannot sign.
- A pinned `public-key` that is not the key's latest version. Failing here means no signature is left behind
  that the verifier would reject.

`decide`, `signFlags`, `verifyFlags`, `cosignMajor` and `tlogLink` are exported so that
[`docker/attest`](../../docker/attest/) can share these rules. For `tlog: none`, the cosign v3 flags are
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

Set `public-key` to the PEM committed in git. The signer verifies with that key, so a signature from any other
key fails the step. Without `public-key`, it verifies with the public key Vault returns. That proves the round
trip, but not which key signed, so the run summary carries a "not pinned" warning.

## `secrets/vault/sign-digest` is superseded

[`secrets/vault/sign-digest`](../../secrets/vault/sign-digest/action.yaml) still works unchanged. It needs a
prior `hashicorp/vault-action` login, and its inputs and outputs are what
[`vionix-signing-canary.yaml`](../../../.github/workflows/vionix-signing-canary.yaml) uses. This signer's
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

The end-to-end check is `vault-selftest.yaml` (plan Task 1.4).

Tests: `node --test actions/build/signer/vault-transit/*.test.ts`.
