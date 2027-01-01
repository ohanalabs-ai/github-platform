# Contributing to github-platform

Everything here is reused by many different callers (build, test, scan, sign, release, deploy) in many orgs and repos.
A contribution must therefore know nothing about **how a caller reaches a service, where it keeps credentials, or how
it schedules its runs**. This document is the design specification every reusable workflow and action must meet. A PR
that breaks it is not merged, whatever else it does.

## The boundary: the platform does the work, the client owns access and scheduling

| Concern | Who owns it | Never in a reusable workflow or product/capability action |
|---|---|---|
| **Network** (Tailscale, VPN, proxies, private runners) | the client workflow's job | `tailscale/join`, `tailscale/connect`, `tailscale/github-action`, any VPN step |
| **Credentials** (Vault, OIDC → service token exchange, cloud logins) | the client workflow's job | a Vault login, `vault/fetch-secrets`, a `*/login-action` that mints a token, an OIDC exchange for a third-party token |
| **Concurrency** (`concurrency:` groups, `queue`, `cancel-in-progress`) | the client workflow (workflow or job level) | any `concurrency:` key, at workflow or job level |
| **The work** (build, scan, record, sign with a given key, deploy) | github-platform | — |

Rules:

1. **Inputs are a URL and a token.** A reusable workflow or action that talks to a service takes its URL and a
   ready-to-use token (as an input or a `secrets:` value) and assumes the service is reachable. It does not decide
   how to reach it or where the token lives. Example: [`actions/build/artifactkeeper`](actions/build/artifactkeeper/)
   (`url`, `token`, `args`) and [`record-run`](actions/build/artifactkeeper/build/record-run/) (`keeper-url`,
   `keeper-token`).
2. **No network joins inside the platform.** A tailnet node, a VPN or a proxy is the client's network design; it
   changes per org, per runner fleet, per event (push vs pull request), and disappears on private runners.
3. **No credential fetches inside the platform.** Vault roles, KV paths, OIDC audiences and service-account choices
   are the client's security design. The platform must not hard-code or default them.
4. **No `concurrency` inside the platform.** GitHub concurrency groups are repository-wide: a group set inside a
   reusable applies to every caller and every use case at once (builds, tests, scans, releases), and its `queue` /
   `cancel-in-progress` choice silently cancels or serializes runs the caller did not expect. Only the caller knows
   which of its runs may overlap. (Reverted: PR #107.)
5. **Connectivity and secrets building blocks are allowed — as separate actions the client calls.**
   [`actions/network/tailscale/*`](actions/network/tailscale/) and [`actions/secrets/vault/*`](actions/secrets/vault/)
   exist so clients do not each rewrite them. They are called **by the client job**, never from inside another
   platform workflow or action.
6. **The `GITHUB_TOKEN` is the runtime's, not a fetch.** Using `github.token` (or a `secrets:` value the caller
   passed) for GHCR or the GitHub API is fine; deriving a new credential from it is not.

## Why it has to be the same job

Every job is a fresh runner. A tailnet joined in one job is gone in the next, and GitHub drops a job output that
contains a masked secret, so a token fetched in a "setup" job cannot be handed to later jobs. The pattern is therefore
**one client job** that does, in order:

```yaml
steps:
  - uses: ohanalabs-ai/github-platform/actions/network/tailscale/join@main        # 1. the client's network
  - uses: ohanalabs-ai/github-platform/actions/secrets/vault/fetch-secrets@main   # 2. the client's token → masked env
  - uses: ohanalabs-ai/github-platform/<the product or capability action>@main    # 3. the work: URL + token
```

A client org that repeats steps 1 + 2 across many workflows may wrap them in **its own** reusable or composite
("platform access") in its own repository. That wrapper belongs to the client, not to github-platform.

Consequence for authors: if the work must run where the network is, ship it as a **composite action** (callable as
step 3), not as a reusable workflow that would need to join the network itself.

## Other rules (unchanged)

- All logic is TypeScript loaded by `actions/github-script` (no npm dependencies, no bash or Python logic), with
  `*.test.ts` beside it.
- Third-party `uses:` are pinned to a full commit SHA with a `# vX` comment. This org's own `uses:` are `@main`;
  `actions.lock` records what each resolved to.
- Workflow names start with an emoji; every workflow writes a run summary.
- A nested reusable job may request only permissions its caller grants (checked at run start, even when its `if` is
  false).

## Known exceptions to migrate

These predate this specification (coarse inventory 2026-12-31, to be confirmed per file). New code must not copy
them; each is to be migrated so the client does the join, the fetch and the concurrency:

- network + credentials inside reusables: `docker-image-attest.yaml`, `docker-scan-attest.yaml`,
  `vault-transit-sign.yaml`, `vionix-signing-canary.yaml`, `scripted-phase.yaml`, `terraform-devsecops-workflow.yaml`,
  `gitops-argocd-group.yaml`, `vionix-cicd-setup.yaml`, `vionix-config-stream-setup.yaml`, `vionix-pr-sha-pinning.yaml`;
- actions that log in themselves: `actions/docker/attest`, `actions/build/signer/vault-transit`,
  `actions/build/cicd-context`, `actions/gitops/argocd-refresh`;
- `concurrency:` inside reusables: `helm-chart-cicd.yaml`, `oci-build-cicd.yaml`,
  `pr-security-synchronizer.yaml`, `vionix-config-stream-setup.yaml`.

## Accepted as is (owner decision 2027-01-01)

These existed before this specification and stay exactly as they are. Do not migrate, widen or copy them:

- `docker-multiarch-cicd.yaml`, the workflow-level `concurrency` group (`${{ github.workflow }}-${{ github.event_name }}-…
  -${{ inputs.image-name-suffix }}-${{ inputs.docker-compose-target-service }}`, `cancel-in-progress: false`). It is the
  same as before PR #107; PR #109 removed only the job-level groups #107 had added.
