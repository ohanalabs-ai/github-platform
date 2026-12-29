# sha-pinning

The reusable workflow [`github-pr-sha-pinning.yaml`](../../../.github/workflows/github-pr-sha-pinning.yaml) runs the
composite [`actions/github/dependencies/sha-pinning`](../../../actions/github/dependencies/sha-pinning/README.md) on a
pull request:

- **🔎 verify** runs on every PR, forks included, with a read-only token. Exactly one of two verify jobs runs,
  selected by `pin-method`:
  - **🔎📌 inline** (default): gha-fix SHA-pins every `uses:` inline, and `gh-actions-lock --verify` checks
    `.github/workflows/actions.lock`, which is written under the SHAs.
  - **🔎🔒 lockfile**: step `uses:` must be exact tags locked in `actions.lock`, and gha-fix pins reusable calls and
    `action.y?ml` files.

  Findings become annotations, a diff in the run summary, and a red check.
- **🩹 fix** runs only for same-repo PRs, only when verify found something, and only with `publish-patch` or
  `auto-commit`. It re-runs the tools in fix mode with the same `pin-method`, publishes the result as the
  `sha-pinning-patch` artifact, and, with `auto-commit` plus `secrets.write-token`, pushes one `github-actions[bot]`
  commit through the
  [`commit`](../../../actions/github/dependencies/sha-pinning/commit/action.yaml) composite.

The generic reusable needs only the GitHub token. It contains no secret system, no private network, no `id-token` and
no App minting.

## Choosing `pin-method`

| | `inline` (default, **our standard**) | `lockfile` |
|---|---|---|
| A step `uses:` after a fix | `actions/checkout@08c6903… # v5.0.0` | `actions/checkout@v5.0.0` |
| Where the commit lives | In the workflow file **and** in `actions.lock` | Only in `actions.lock` |
| `actions.lock` | Written with `gh actions-lock --no-narrow` when `lockfile: true` (default), which keeps the inline SHAs | Written with `gh actions-lock` (narrows `@v4` to an exact tag) |
| Transitive actions of remote composites | Locked by `actions.lock` | Locked by `actions.lock` |
| StepSecurity, OpenSSF Scorecard (Pinned-Dependencies), zizmor | See a pinned action | See a tag (these tools flag it as unpinned) |
| Who rewrites what | gha-fix: every `uses:` in workflows and `action.y?ml` files | gha-fix: reusable-workflow calls and `action.y?ml` files; gh-actions-lock: step `uses:` |

Only `actions.lock` reaches the actions nested inside someone else's composite. Probed on 2026-12-28 with the pinned
v0.5.1 binary:

- **Nested SHA pins are locked two levels deep.** `aquasecurity/trivy-action@v0.36.0` produced 1 pin plus 4
  transitive ones: `aquasecurity/setup-trivy`, then the `actions/cache` and `actions/checkout` inside it.
- **Mutable nested refs are frozen to a commit.** `ohanalabs-ai/actions/docker/ref-build@main` nests
  `ohanalabs-ai/actions/...@main` and `anchore/sbom-action@v0.17.3`. They were recorded as commits 4058309 and
  f5e124a, plus 10 more transitive pins.
- **`--no-narrow` keeps inline `@<sha> # vX` lines byte for byte.** It writes the same set of locked commits as the
  narrowing run, and `--verify` passes ("All 1 workflow valid"). It prints a hint ("pinned to a bare SHA without a
  tag ref"), but every lock entry still records its tag in `ref:`.

So `inline` with `lockfile: true` gives scanners an inline pin and gives the runner a lock that covers the transitive
dependencies. Use `lockfile` only for a repository that follows GitHub's tag-plus-lockfile model and accepts the
scanner findings.

## Open-source caller

```yaml
jobs:
  sha-pinning:
    uses: ohanalabs-ai/github-platform/.github/workflows/github-pr-sha-pinning.yaml@<sha> # main
    permissions: { contents: read, pull-requests: read }
    with:
      pin-method: inline                                  # default; or lockfile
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

1. Run the pinning once and commit the result:
   - For `inline`, run `gha-fix pin --strict-pinning-202508`, then `gh actions-lock --ignore-local-actions --no-narrow`.
   - For `lockfile`, run `gh actions-lock --ignore-local-actions`.

   A run on the whole directory prunes stale entries. The easiest way to get both steps is the reusable's fix job
   (`publish-patch` or `auto-commit`).
2. Add CODEOWNERS for `.github/workflows/actions.lock`.
3. For the enterprise client, the owner creates the App, its Vault record and the role listed in the action README.

## Self-tests

- `sha-pinning-selftest-open-source.yaml` needs only `github.token`. Its fixture job runs once per `pin-method` (a
  matrix), and both runs must lock the transitive `actions/attest` inside `actions/attest-build-provenance`.
- `sha-pinning-selftest-enterprise.yaml` depends on Vault and Tailscale. It is gated on `SHA_PINNING_ENTERPRISE_READY`
  and a workflow_dispatch on main.

`actions-pin-version-setting-lint.yaml` (bash + reviewdog, older image) is superseded by this workflow.
`terraform-devsecops-workflow.yaml` still calls the old workflow until it migrates.
