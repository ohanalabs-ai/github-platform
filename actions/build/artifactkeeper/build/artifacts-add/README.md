# 🧾 artifactkeeper build artifacts-add

Attach artifacts to a recorded build: `ak builds add-artifacts <id> --artifact name:path:sha256:size_bytes[:module]`,
with one `--artifact` per artifact.

```yaml
- uses: ohanalabs-ai/github-platform/actions/build/artifactkeeper/build/artifacts-add@main
  with:
    url: https://keeper.example.com
    token: ${{ env.AK_TOKEN }}                # fetched by the client job
    build-id: ${{ steps.build.outputs.build-id }}
    install: "false"                      # build/create already installed ak in this job
    artifacts: |
      app:docker-local/my-org/my-app:3b0c…64 hex…:52428800:image
      app.tar:generic-local/my-org/app.tar:9f1e…64 hex…:1024
```

`artifacts` is either one spec per line (blank lines and `#` comments are ignored) or a JSON array of spec strings or
objects `{"name","path","sha256","size_bytes","module"}`.

Each artifact is validated before anything is sent:

- `sha256`: exactly 64 hex characters, **without** a `sha256:` prefix (an image digest `sha256:<hex>` must be
  stripped; a spec with the prefix is refused with that hint). Lower-cased.
- `name`, `path`, `module`: no `:` (the spec separator: `ak` splits on it), no control or bidi characters, at most
  256 / 1024 / 128 characters.
- `size_bytes`: a non-negative integer.
- at most 200 artifacts per call, 256 KiB of input.

| input | default | |
|---|---|---|
| `url` | required | the Keeper instance (https) |
| `token` | required | the build creator's (or an admin's) token, `write:artifacts` scope; masked, never on argv |
| `build-id` | required | a UUID: build/create's `build-id` |
| `artifacts` | required | see above |
| `ak-version` | `1.12.0` | pinned in [`../../install.ts`](../../install.ts) |
| `install` | `true` | `false` when an earlier step of the job installed `ak` |

Outputs: `count`, `output-file`.

Keeper lets only the build's creator or an admin attach artifacts (`POST /api/v1/builds/{id}/artifacts`), so use the
token that created the build.
