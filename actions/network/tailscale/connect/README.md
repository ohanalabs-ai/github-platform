# 🌐 tailscale/connect

Join the runner to the tailnet with whichever credential **this run** can use, decided in one place
([`decide.ts`](decide.ts), unit-tested), then optionally `tailscale ping` the target, and write a run summary of
what was chosen and why. A connectivity action: it knows Tailscale, not what the job reaches through it.

```yaml
- uses: ./.platform/actions/network/tailscale/connect
  with:
    oauth-client-id: ${{ secrets.TS_OAUTH_CLIENT_ID }}          # pull_request runs: the OAuth client
    oauth-secret: ${{ secrets.TS_OAUTH_SECRET }}
    federated-client-id: ${{ vars.TS_FEDERATED_CLIENT_ID }}     # other runs: the secretless federated identity
    audience: ${{ vars.TS_FEDERATED_AUDIENCE }}
    ping: my-service.tailnet-name.ts.net                        # optional
```

| `mode` | chooses |
|---|---|
| `auto` (default) | **federated** when a client id + `audience` are given and the event is not `pull_request` / `pull_request_target` (the federated identity admits `refs/heads/*` only); else **oauth** when `oauth-client-id` + `oauth-secret` are given; else fails, naming what is missing |
| `oauth` | the OAuth client (needs `oauth-client-id` + `oauth-secret`) |
| `federated` | the federated identity (needs a client id + `audience`; fails on a pull_request run) |

| input | default | |
|---|---|---|
| `oauth-client-id`, `oauth-secret` | — | the OAuth client (secrets) |
| `federated-client-id` | `oauth-client-id` | the federated identity's client id (an identifier, not a secret) |
| `audience` | — | the federated identity's audience; the job needs `permissions: id-token: write` |
| `tags` | `tag:ci` | node tags, granted to the credential |
| `args` | — | extra `tailscale up` flags. **Not** `--accept-routes`: `tailscale/github-action` v4 adds it itself and a second copy fails `tailscale up` (a warning flags it) |
| `ping` | — | hosts to `tailscale ping` until they answer (6 attempts, 5 s apart); unreachable fails the step |
| `version` | `1.94.2` | the Tailscale version `tailscale/github-action` installs (its own default) |

Output: `mode` (`oauth` | `federated`). The steps see only booleans ("was the secret given?"), never a value; the
summary shows the mode, the reason, the tags, the node and the ping results.

This replaces, for new code, the decisions copied inline in `gitops-argocd-group.yaml` and `scripted-phase.yaml`
(OAuth only, `tailscale/github-action` v3 with `--accept-routes` passed by hand) and the federated-only
[`join`](../join/). Those callers are migrated separately; `join` is unchanged. Tests: `decide.test.ts`.
