# 🔐 secrets/vault/fetch-secrets

Read secrets from Vault's KV v2 with the job's **GitHub OIDC token**, in one step, in native TypeScript
([`../lib/fetch-secrets.ts`](../lib/fetch-secrets.ts)) — no `hashicorp/vault-action`:

1. `core.getIDToken(audience)` → `POST {url}/v1/auth/{path}/login` `{role, jwt}`;
2. for each entry `GET {url}/v1/{kv path}` → `data.data[key]` (one read per path);
3. **`core.setSecret(value)` first** (and each line of a multi-line value), then `core.exportVariable` /
   `core.setOutput(ENV_NAME)`;
4. **always** `POST /v1/auth/token/revoke-self` (in `finally`; a failed read still revokes).

It is all-or-nothing: a failed read exports nothing. Never prints a value, the Vault token or the JWT; errors name the
path and key only (plus Vault's own error text for a failed login, e.g. a role that does not exist).

```yaml
permissions: { id-token: write, contents: read }
steps:
  - uses: ./.platform/actions/secrets/vault/fetch-secrets
    with:
      url: ${{ vars.VAULT_ADDR }}
      role: gha-customers-pr
      audience: https://github.com/planeodev
      secrets: |
        planeo/data/clouds/aws/eks/platform/artifact-keeper/automation api_token | AK_TOKEN ;
  - run: some-tool --token-from-env AK_TOKEN    # later steps read env.AK_TOKEN (masked)
```

| input | default | |
|---|---|---|
| `url` | — | Vault / OpenBao URL |
| `role` | — | the JWT auth role |
| `path` | `jwt` | the JWT auth mount |
| `audience` | GitHub's default | the OIDC token's audience (the role's `bound_audiences`) |
| `ca-certificate` | — | PEM for a private CA; then requests go through `node:https` with `ca` (global `fetch` cannot take a CA without a dependency) |
| `namespace` | — | `X-Vault-Namespace` |
| `secrets` | — | `<kv-v2 path> <key> \| <ENV_NAME> ;` entries, one or more per line, `#` comments allowed. Rejected with the line number: a missing `;`, a malformed entry, a path that is not `<mount>/data/…`, `..` segments, an env name not matching `^[A-Z_][A-Z0-9_]*$`, a duplicate env name |
| `export-env` | `true` | export each `ENV_NAME` to later steps |
| `outputs` | `true` | also set each `ENV_NAME` as an output of the inner step. A composite action cannot declare dynamic outputs, so a **caller reads `env.<ENV_NAME>`**; the declared output is `env-names` (names only) |

The run summary lists the Vault URL, mount, role, whether the token was revoked, and each path / key / env name read —
names only.

**OpenBao** is API-compatible (the same login, KV v2 and revoke-self endpoints): switching the store means changing
this one action, not its callers. Tests: `node --test actions/secrets/vault/lib/fetch-secrets.test.ts` (parser, and
login → read → revoke with an injected HTTP client; no network).
