# actions/oci

The TypeScript steps of [`oci-build-cicd.yaml`](../../.github/workflows/oci-build-cicd.yaml): build an OCI image
without a Dockerfile (Bazel, Nix, or Bazel with Nix toolchains), push it with crane, and publish it under the same names, tags and outputs as
[`docker-multiarch-cicd.yaml`](../../.github/workflows/docker-multiarch-cicd.yaml). Each module exports
`run({ core, exec, github, context })` for `actions/github-script` and reads its inputs from the environment
(documented in its header). No npm dependencies; pure functions are covered by `lib.test.ts`
(`node --test actions/oci/*.test.ts` — pass the files).

| Module | Step |
|---|---|
| `lib.ts` | the pure core: image base, PR / ref / release tag schemes, builder policy, OCI layout + platform checks, comment and release markdown |
| `vars.ts` | 🧭 the image name and tags of one job (`MODE=pr|ref|release`); refuses an unimplemented `builder` first |
| `tools.ts` | 🔧 bazelisk + crane, pinned by version and SHA-256; Bazel from `.bazelversion`, verified by bazelisk |
| `build.ts` | 🏗️ bazel: `bazel build` + `bazel cquery --output=files`, layout + platform checks · nix / bazel-nix: the per-platform archives or layouts, every claim re-checked (§5.3 of DESIGN-bazel-build-coverage.md: relative paths, digest recomputed, platform from the config) |
| `nix.ts` | 🧊 builder nix, one platform per job: `nix build` of the flake's image (an uncompressed Docker image archive), platform check |
| `bazelnix.ts` | 🧩 builder bazel-nix, one platform per job (untrusted tier): `bazel build` of the host-platform `oci_image` with Nix toolchains, scrubbed env, `bazel shutdown`; hands over `<arch>/` + `build-<arch>.json` (the IMAGES contract) |
| `tar.ts` | a dependency-free reader for that archive's manifest.json + config |
| `push.ts` | 📤 bazel: `crane push` of the layout + digest check · nix / bazel-nix: each archive or layout pushed by digest, `crane index append` to the first tag · then `crane tag` for the rest |
| `comment.ts` | 💬 the sticky `<!-- oci-meta[: suffix] -->` PR comment (PR, merged-PR ref and SLSA variants) |
| `sbom.ts` | 🧾 the SBOM coverage gate: counts the application (language-ecosystem) packages in the Syft SBOM (the attested one the scan consumes; OS packages are kept but not counted), names the Go runtime, fails below `sbom-min-app-packages` |
| `delete.ts` | 🗑️ the PR preview package on close |
| `cosign.ts` | 🔏 `attestation-mode: cosign` (keyless; same SLSA predicate as the Docker workflow) |
| `dockerhub.ts` | 🐋 optional release mirror with `crane copy` |
| `release.ts` | 📝 draft release (prepare) and the SLSA section + publish |
| `slsa.ts` | 🛡️ the slsa-report job's input resolution and result summary; the verification itself is [`actions/docker/build-attestation`](../docker/build-attestation/README.md) (`COMMENT_ON_PR: "false"` — `comment.ts` embeds its `summary_markdown`) |

Licences of the toolchain (`license.spdx_id` of each repository, checked 2026-12-01): bazelbuild/bazel Apache-2.0,
bazelbuild/bazelisk Apache-2.0, google/go-containerregistry (crane) Apache-2.0; for builder nix NixOS/nix LGPL-2.1
(CI runner only — nothing of it ships in an image), cachix/install-nix-action Apache-2.0, nix-community/cache-nix-action MIT.

`docker-multiarch-cicd.yaml` still computes the same names and tags in bash (and through
`ohanalabs-ai/actions/docker/ref-build`); moving it onto `lib.ts` is a separate change, kept out of this one so the
Docker pipeline's behaviour does not move.
