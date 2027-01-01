---
name: github-platform-reusable-boundaries
description: MUST be used before adding or changing ANY reusable workflow (.github/workflows/* with workflow_call) or action (actions/**, products/**) in github-platform. The platform is generic and must not assume enterprise choices. It never joins a private network (Tailscale, VPN), never pulls credentials from a centralized secret store (Vault, a cloud secret manager, an OIDC → service-token exchange, a login-action that mints a token) and never defines `concurrency`. Those belong to the CLIENT workflow's job, which passes the platform a URL and a token. Use it also when a review, a CI failure or a feature request tempts you to "just add the tailscale join / vault login / concurrency group here".
---

# github-platform: the platform does the work, the client owns access and scheduling

github-platform is reused by many callers in many orgs for build, test, scan, sign, release and deploy. Some callers
use Tailscale and Vault. Others use another VPN, private runners, GitHub secrets, a cloud secret manager, or nothing at
all. **Tailscale (network partition) and Vault (centralized secrets) are enterprise-level choices of a client.** The
platform must never build them in.

## The rule (owner, 2026-12-31: binding, repeated many times)

In any reusable workflow or any product or capability action of this repo:

| Never | Instead |
|---|---|
| join a network: `actions/network/tailscale/{join,connect}`, `tailscale/github-action`, any VPN or proxy step | assume the service is reachable; the **client job** joins its own network first |
| fetch a credential: a Vault login, `actions/secrets/vault/*`, `hashicorp/vault-action`, an OIDC exchange for a third-party token, a `*/login-action` that mints a token | take a ready token as an input or a `secrets:` value; the **client job** fetches it first |
| define `concurrency:` (workflow or job level, `queue`, `cancel-in-progress`) | leave scheduling to the **caller**: groups are repository-wide and would hit every caller and use case at once |
| hard-code or default a Vault role, KV path, OIDC audience, tailnet tag or service account | expose generic inputs (`url`, `token`) with no enterprise default |

Inputs are **a URL and a token**. Using `github.token`, or a secret the caller passed, for GHCR or the GitHub API is
fine. Deriving a new credential from it inside the platform is not.

## Why it has to be the client's SAME job

Every job is a fresh runner. A tailnet joined in one job is gone in the next, and GitHub drops a job output that holds
a masked secret, so a "setup job" cannot hand a token to later jobs. The client therefore does, in ONE job:

```yaml
steps:
  - uses: ohanalabs-ai/github-platform/actions/network/tailscale/join@main      # 1. the client's network (its choice)
  - uses: ohanalabs-ai/github-platform/actions/secrets/vault/fetch-secrets@main # 2. the client's token → masked env
  - uses: ohanalabs-ai/github-platform/<product or capability action>@main      # 3. the platform: URL + token only
```

- Work that must run where the network is ships as a **composite action** (step 3), not as a reusable workflow that
  would have to join the network itself.
- The connectivity and secrets actions in `actions/network/` and `actions/secrets/` are building blocks **for clients**.
  Only a client job calls them, never another platform workflow or action.
- A client org that repeats steps 1 + 2 may wrap them in its **own** "platform access" reusable or composite, in its
  own repository, never here.

## Before you open a PR here: self-check

```bash
# code only (workflows, action.yaml, TypeScript); README examples of the CLIENT job are allowed.
# Every hit is a violation, unless the file is under actions/network/ or actions/secrets/ themselves.
git diff origin/main...HEAD -- '.github/workflows/*.yaml' '.github/workflows/*.yml' '*action.yaml' '*.ts' \
  | grep -nE '^\+.*(concurrency:|tailscale/(join|connect)|tailscale/github-action|secrets/vault/|vault-action|login-action|/auth/ci/token)'
```

Existing exceptions predate the rule and are tracked for migration (signing reusables and others; the full list is in
`CONTRIBUTING.md`). **Do not copy them**, and do not use them as precedent.

`docker-multiarch-cicd.yaml`'s workflow-level `concurrency` group (line ~412) is **accepted as is** (owner decision
2027-01-01): it existed before PR #107. Leave it exactly as it is. Do not "fix" it, move it, add `queue`, or add more
groups next to it.

## History: why this skill exists

- PR #107 added `concurrency` (`queue: max`) inside `docker-multiarch-cicd` release jobs. It was reverted by PR #109.
- PR #108's first version shipped a reusable that joined the tailnet and minted a Keeper token itself. It was reworked
  into the composite `actions/build/artifactkeeper/build/record-run` (`keeper-url` + `keeper-token`).
- The rule was already in README.md "Authoring rule" (PR 94, 2026-12-25) and was still missed. Read this skill, not
  only the README.
