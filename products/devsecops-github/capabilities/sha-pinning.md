# sha-pinning

The reusable workflow [`github-pr-sha-pinning.yaml`](../../../.github/workflows/github-pr-sha-pinning.yaml) runs the
composite [`actions/github/dependencies/sha-pinning`](../../../actions/github/dependencies/sha-pinning/README.md) on a
pull request:

- **🔎 verify** runs on every PR, forks included, with a read-only token. gha-fix SHA-pins reusable-workflow calls
  and `action.y?ml` files, and `gh-actions-lock --verify` checks step `uses:` against `.github/workflows/actions.lock`.
  Findings become annotations, a diff in the run summary, and a red check.
- **🩹 fix** runs only when `auto-commit: true`, only for same-repo PRs, and only when verify found something. It
  re-runs the tools in fix mode, then mints a repo-scoped GitHub App token from Vault and pushes one commit as
  `github-actions[bot]`.

```yaml
jobs:
  sha-pinning:
    uses: ohanalabs-ai/github-platform/.github/workflows/github-pr-sha-pinning.yaml@<sha> # main
    permissions: { contents: read, pull-requests: read, id-token: write }
    with:
      auto-commit: true
      join-tailscale: true
      tailscale-oauth-client-id: ${{ vars.TS_FEDERATED_CLIENT_ID }}
      tailscale-audience: ${{ vars.TS_FEDERATED_AUDIENCE }}
```

Onboarding a repository:

1. Run `gh actions-lock --ignore-local-actions` once and commit the rewritten workflows and `actions.lock`. A run on
   the whole directory prunes stale entries.
2. Add CODEOWNERS for `.github/workflows/actions.lock`.
3. For auto-commit, the owner creates the App record and the Vault role listed in the action README.

`actions-pin-version-setting-lint.yaml` (bash + reviewdog, older image) is superseded by this workflow.
`terraform-devsecops-workflow.yaml` still calls the old workflow until it migrates.
