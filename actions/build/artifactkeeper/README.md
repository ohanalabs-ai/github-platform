# 📦 artifactkeeper

A **capability**: install the Artifact Keeper CLI (`ak`) and run **one** `ak` command against an instance. It takes
`url`, `token` and `args`, and assumes the instance is reachable from the runner. How the runner reaches the instance
and where the token comes from are the caller's business (see the [authoring rule](../../../README.md#authoring-rule)).

Used by [devsecops-artifactkeeper](../../../products/devsecops-artifactkeeper/README.md), and usable on its own for
any `ak` command:

```yaml
- uses: ./.platform/actions/build/artifactkeeper
  with:
    url: https://artifactkeeper.example.com
    token: ${{ secrets.KEEPER_TOKEN }}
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
- Tests: `artifactkeeper.test.ts` (`node --test`, run by `actions-typescript-selftest`).

The product actions load `install.ts` and `run.ts` relative to their own path (the relative-import pattern of the
actions that load a sibling `../lib`), so the capability has one implementation whether it is used directly or through the product.
