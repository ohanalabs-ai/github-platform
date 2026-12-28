# 🔑 secrets/vault

| Action | What |
|---|---|
| [`setup-config-stream`](setup-config-stream/) | create (KV `cas: 0`) or `rotate` (compare-and-set) the org's `CONFIG_STREAM_KEY` at `<kv-mount>/global/<github-host>/<org>/platform/vionix/config-stream`; optional org-secret copy via `gh secret set` (GitHub's REST API needs a libsodium sealed box — no npm here) |
| [`get-config-stream`](get-config-stream/) | read it, mask it, export env `CONFIG_STREAM_KEY` — skipped when the org-secret copy is already in the env |
| [`revoke-token`](revoke-token/) | `auth/token/revoke-self` — run `if: always()` at the end of a job that logged in |
| [`fetch-secrets`](fetch-secrets/) | its **own** login: GitHub OIDC → JWT role → KV v2 reads (`<path> <key> \| <ENV> ;`), each value masked then exported as env, the token revoked in the same step; no third-party action, optional private CA; OpenBao-compatible |

The config-stream actions and `revoke-token` need a prior `hashicorp/vault-action` login with `exportToken: true` (`VAULT_ADDR` +
`VAULT_TOKEN`; optional `VAULT_NAMESPACE`). Logic: [`lib/config-stream.ts`](lib/config-stream.ts), [`lib/fetch-secrets.ts`](lib/fetch-secrets.ts);
tests: `node --test actions/secrets/vault/lib/*.test.ts`. The key value is never printed.

**Shared client:** [`lib/client.ts`](lib/client.ts) is the one Vault HTTP client of the actions that do their
own login (`fetch-secrets`, and the Transit signer
[`actions/build/signer/vault-transit`](../../build/signer/vault-transit/)): `normalizeUrl` · `safePath` ·
`caHttp` (PEM or base64 PEM) · `class Vault` (`login`, `revokeSelf`, `kvRead`, `kvWriteCas`, `transitKey`,
`transitSign`) · `loginFromEnv` (masks the JWT and the client token before any log line). No npm dependency;
the HTTP function is injectable, so its tests use a fake Vault.
