# 📦 artifactkeeper

Install the Artifact Keeper CLI (`ak`) and run **one** `ak` command against an instance. Used by
[`artifact-keeper.yaml`](../../../.github/workflows/artifact-keeper.yaml) ([devsecops-artifactkeeper](../../../products/devsecops-artifactkeeper/README.md));
usable on its own for any `ak` command.

```yaml
- uses: ./.artifactkeeper-platform/actions/build/artifactkeeper/connect   # tailnet + the token from Vault
  id: connect
  with: { vault-addr: …, vault-jwt-audience: …, vault-role: …, token-vault-path: …, tailscale-oauth-client-id: …, tailscale-oauth-secret: … }
- uses: ./.artifactkeeper-platform/actions/build/artifactkeeper
  with:
    url: https://artifactkeeper.platform.planeo.dev
    token: ${{ steps.connect.outputs.token }}
    args: '["repo","list"]'          # any ak command, as a JSON array — never a shell string
```

| input | default | |
|---|---|---|
| `url` | — | `AK_INSTANCE` |
| `token` | — | `AK_TOKEN`; masked, never on argv or in logs |
| `args` | — | the command as a JSON array of strings; empty → install only |
| `format` | `json` | `AK_FORMAT` |
| `allow-failure` | `false` | `true` → a non-zero exit is an output (a plan that is not applicable exits 7) |
| `output-file` | under `RUNNER_TEMP` | where stdout goes |
| `ak-version` | `1.12.0` | must be pinned in `install.ts` |
| `install` | `true` | `false` when an earlier step of the job installed it |

Outputs: `exit-code`, `output-file`, `version`.

- **`install.ts`** downloads `ak-linux-{amd64,arm64}` from the
  [release](https://github.com/artifact-keeper/artifact-keeper-cli/releases) and checks the sha256 pinned in the file
  (the `docker/image-security/install.ts` pattern), never the upstream `curl … | sh` installer. A new version is a
  reviewed edit of `PINS`, with the digests from `gh release view vX.Y.Z -R artifact-keeper/artifact-keeper-cli --json assets`.
- **`run.ts`** runs `ak` with `AK_NO_INPUT=1` (never prompts; destructive commands then need `--yes`), `AK_COLOR=never`,
  and the action's raw `INPUT_*` variables removed from its environment.
- **`connect/`** joins the tailnet (the Tailscale OAuth client, which works on `pull_request` runs, or the secretless
  federated identity, `refs/heads/*` only) and reads the token from Vault with `hashicorp/vault-action` (JWT role).
- **`document.ts` · `discover.ts` · `plan.ts` · `aggregate.ts`** are the reusable workflow's logic; tests in
  `document.test.ts` and `pipeline.test.ts` (`node --test`, run by `actions-typescript-selftest`).
