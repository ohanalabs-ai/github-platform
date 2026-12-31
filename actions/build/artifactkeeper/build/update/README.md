# 🧾 artifactkeeper build update

Set a recorded build's status: `ak builds update <id> --status pending|running|success|failed|cancelled
[--finished-at <RFC 3339>]`.

```yaml
- if: always() && steps.build.outputs.build-id != ''
  uses: ohanalabs-ai/github-platform/actions/build/artifactkeeper/build/update@main
  with:
    url: https://keeper.example.com
    token: ${{ env.AK_TOKEN }}                # fetched by the client job
    build-id: ${{ steps.build.outputs.build-id }}
    status: ${{ job.status == 'success' && 'success' || 'failed' }}
    install: "false"
```

| input | default | |
|---|---|---|
| `url` | required | the Keeper instance (https) |
| `token` | required | the build creator's (or an admin's) token, `write:artifacts` scope; masked, never on argv |
| `build-id` | required | a UUID: build/create's `build-id` |
| `status` | required | `pending`, `running`, `success`, `failed` or `cancelled` |
| `finished-at` | now for a final status | RFC 3339; none for `pending` / `running` |
| `ak-version` | `1.12.0` | pinned in [`../../install.ts`](../../install.ts) |
| `install` | `true` | `false` when an earlier step of the job installed `ak` |

Outputs: `status`, `output-file`.

Keeper lets only the build's creator or an admin update it (`PUT /api/v1/builds/{id}`).

`job.status` in one job only knows that job. For the status of a whole run, failures and cancellations included, use
the [reusable workflow](../README.md), which reads every job's result.
