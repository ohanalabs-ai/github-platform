# 🧾 artifactkeeper build create

Record a build in Artifact Keeper: `ak builds create <name> --number <n> [--agent] [--started-at] [--vcs-url]
[--vcs-revision] [--vcs-branch] [--vcs-message] [--metadata <json>]`. Output: `build-id`.

```yaml
# The CLIENT job reaches Keeper and holds the token BEFORE this step (its own network and secret store,
# e.g. tailscale/join + vault/fetch-secrets → env AK_TOKEN). This action never joins a network or fetches a token.
steps:
  - id: build
    uses: ohanalabs-ai/github-platform/actions/build/artifactkeeper/build/create@main
    with:
      url: https://keeper.example.com
      token: ${{ env.AK_TOKEN }}
      name: ${{ github.repository }}/${{ github.workflow }}
      number: ${{ github.run_number }}            # NEVER github.run_id: Keeper's build_number is an i32
      vcs-url: ${{ github.server_url }}/${{ github.repository }}
      vcs-revision: ${{ github.sha }}
      vcs-branch: ${{ github.ref_name }}
      metadata: '{"run_id": ${{ github.run_id }}, "run_attempt": ${{ github.run_attempt }}}'
  - run: echo "build ${{ steps.build.outputs.build-id }}"
```

| input | default | |
|---|---|---|
| `url` | required | the Keeper instance (https) |
| `token` | required | a token with the `write:artifacts` scope; masked, only in `ak`'s environment (`AK_TOKEN`) |
| `name` | required | the positional build name, passed after `--` |
| `number` | required | 1 to 2147483647: `github.run_number` |
| `agent`, `vcs-branch` | — | free text, control characters removed |
| `started-at` | server's now | RFC 3339 |
| `vcs-url` | — | https, no credentials |
| `vcs-revision` | — | 7 to 64 hex characters |
| `vcs-message` | — | newlines kept, other controls removed, at most 4096 characters |
| `metadata` | — | a JSON object, at most 64 KiB; a value shaped like a token, a secret or a Vault path is refused |
| `ak-version` | `1.12.0` | pinned in [`../../install.ts`](../../install.ts) |
| `install` | `true` | `false` when an earlier step of the job installed `ak` |

Outputs: `build-id` (UUID, from `ak`'s JSON output), `output-file`.

Steps: 🧮 validate (`../lib/record.ts` `prepareCreate`) → ⬇️ install (`../../install.ts`) → 🧾 run
(`../../run.ts`, `AK_FORMAT=json`) → 🆔 read the id (`readBuildId`). Any invalid input fails the first step and
nothing is sent. Keeper accepts the create from any principal with `write:artifacts`.

Composite actions have no `post:` hook. To record a whole run, failures included, use the
[reusable workflow](../README.md).
