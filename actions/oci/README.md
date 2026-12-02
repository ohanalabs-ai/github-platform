# actions/oci

The TypeScript steps of [`oci-build-cicd.yaml`](../../.github/workflows/oci-build-cicd.yaml): build an OCI image
without a Dockerfile (Bazel today), push it with crane, and publish it under the same names, tags and outputs as
[`docker-multiarch-cicd.yaml`](../../.github/workflows/docker-multiarch-cicd.yaml). Each module exports
`run({ core, exec, github, context })` for `actions/github-script` and reads its inputs from the environment
(documented in its header). No npm dependencies; pure functions are covered by `lib.test.ts`
(`node --test actions/oci/lib.test.ts actions/oci/sbom.test.ts`).

| Module | Step |
|---|---|
| `lib.ts` | the pure core: image base, PR / ref / release tag schemes, builder policy, OCI layout + platform checks, comment and release markdown |
| `vars.ts` | 🧭 the image name and tags of one job (`MODE=pr|ref|release`); refuses an unimplemented `builder` first |
| `tools.ts` | 🔧 bazelisk + crane, pinned by version and SHA-256; Bazel from `.bazelversion`, verified by bazelisk |
| `build.ts` | 🏗️ `bazel build` + `bazel cquery --output=files`; checks the layout (one root manifest, sha256) and the platforms |
| `push.ts` | 📤 `crane push` of the layout to the first tag, `crane tag` for the rest, digest check |
| `comment.ts` | 💬 the sticky `<!-- oci-meta[: suffix] -->` PR comment (PR, merged-PR ref and SLSA variants) |
| `sbom.ts` | 🧾 the SBOM coverage gate: counts the application (language-ecosystem) packages in the Syft SBOM (the attested one the scan consumes; OS packages are kept but not counted), names the Go runtime, fails below `sbom-min-app-packages` |
| `delete.ts` | 🗑️ the PR preview package on close |
| `cosign.ts` | 🔏 `attestation-mode: cosign` (keyless; same SLSA predicate as the Docker workflow) |
| `dockerhub.ts` | 🐋 optional release mirror with `crane copy` |
| `release.ts` | 📝 draft release (prepare) and the SLSA section + publish |
| `slsa.ts` | 🛡️ the slsa-report job's input resolution and result summary |

Licences of the toolchain (`license.spdx_id` of each repository, checked 2026-12-01): bazelbuild/bazel Apache-2.0,
bazelbuild/bazelisk Apache-2.0, google/go-containerregistry (crane) Apache-2.0.

`docker-multiarch-cicd.yaml` still computes the same names and tags in bash (and through
`ohanalabs-ai/actions/docker/ref-build`); moving it onto `lib.ts` is a separate change, kept out of this one so the
Docker pipeline's behaviour does not move.
