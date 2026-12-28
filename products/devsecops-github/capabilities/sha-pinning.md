# sha-pinning

The reusable workflow [`github-pr-sha-pinning.yaml`](../../../.github/workflows/github-pr-sha-pinning.yaml) runs the
composite [`actions/github/dependencies/sha-pinning`](../../../actions/github/dependencies/sha-pinning/README.md) on a
pull request:

- **🔎 verify** runs on every PR, forks included, with a read-only token. gha-fix SHA-pins reusable-workflow calls and
  `action.y?ml` files, and `gh-actions-lock --verify` checks step `uses:` against `.github/workflows/actions.lock`.
  Findings become annotations, a diff in the run summary, and a red check.
- **🩹 fix** runs only for same-repo PRs, only when verify found something, and only with `publish-patch` or
  `auto-commit`. It re-runs the tools in fix mode, publishes the result as the `sha-pinning-patch` artifact, and, with
  `auto-commit` plus `secrets.write-token`, pushes one `github-actions[bot]` commit through the
  [`commit`](../../../actions/github/dependencies/sha-pinning/commit/action.yaml) composite.

The generic reusable needs only the GitHub token. It contains no secret system, no private network, no `id-token` and
no App minting.

## Open-source caller

```yaml
jobs:
  sha-pinning:
    uses: ohanalabs-ai/github-platform/.github/workflows/github-pr-sha-pinning.yaml@<sha> # main
    permissions: { contents: read, pull-requests: read }
    with:
      auto-commit: true                                   # optional
    secrets:
      write-token: ${{ secrets.SHA_PINNING_WRITE_TOKEN }} # optional: fine-grained PAT / App token, contents + workflows write
```

## Enterprise caller (ours)

```yaml
jobs:
  sha-pinning:
    uses: ohanalabs-ai/github-platform/.github/workflows/vionix-pr-sha-pinning.yaml@<sha> # main
    permissions: { contents: read, pull-requests: read, id-token: write }
    with:
      tailscale-oauth-client-id: ${{ vars.TS_FEDERATED_CLIENT_ID }}
      tailscale-audience: ${{ vars.TS_FEDERATED_AUDIENCE }}
```

[`vionix-pr-sha-pinning.yaml`](../../../.github/workflows/vionix-pr-sha-pinning.yaml) has two jobs:

1. It calls the generic reusable with `publish-patch: true`.
2. Its `commit` job runs, in order: tailnet join, Vault login, App token, the patch downloaded by id, a checkout of
   `head-ref` (refused if HEAD != `head-sha`), the commit composite, and a Vault token revoke.

Vault binds the role to `job_workflow_ref` =
`ohanalabs-ai/github-platform/.github/workflows/vionix-pr-sha-pinning.yaml@refs/heads/main`. No caller's
PR-editable workflow can therefore read the App key. Other enterprises: copy this client and bind your secret system to
its `job_workflow_ref`.

## Onboarding a repository

1. Run `gh actions-lock --ignore-local-actions` once and commit the rewritten workflows and `actions.lock`. A run on
   the whole directory prunes stale entries.
2. Add CODEOWNERS for `.github/workflows/actions.lock`.
3. For the enterprise client, the owner creates the App, its Vault record and the role listed in the action README.

## Self-tests

- `sha-pinning-selftest-open-source.yaml` needs only `github.token`.
- `sha-pinning-selftest-enterprise.yaml` depends on Vault and Tailscale. It is gated on `SHA_PINNING_ENTERPRISE_READY`
  and a workflow_dispatch on main.

`actions-pin-version-setting-lint.yaml` (bash + reviewdog, older image) is superseded by this workflow.
`terraform-devsecops-workflow.yaml` still calls the old workflow until it migrates.
