# Agent instructions: github-platform

Read [`.claude/skills/github-platform-reusable-boundaries/SKILL.md`](.claude/skills/github-platform-reusable-boundaries/SKILL.md)
before changing any reusable workflow or action here. The short form:

1. **This platform is generic.** It must not assume a client's enterprise-level choices: no **network partition**
   (Tailscale, VPN) and no **centralized secrets** (Vault server, cloud secret manager, OIDC → service-token exchange,
   token-minting login actions) inside any reusable workflow or action.
2. **Inputs are a URL and a token.** The CLIENT workflow's job joins its network and fetches its token, then calls the
   platform action in the same job.
3. **No `concurrency:`** in any reusable workflow or action. Scheduling belongs to the caller.
4. Existing violations predate the rule. They are listed for migration (`CONTRIBUTING.md`) and are not precedent.

Also: all logic is TypeScript via `actions/github-script` (no npm dependencies, no bash or Python logic) with
`*.test.ts` beside it. Third-party `uses:` are SHA-pinned with `# vX`; this org's own `uses:` are `@main`. Workflow
names start with an emoji, and every workflow writes a run summary. See README.md "Authoring rule".
