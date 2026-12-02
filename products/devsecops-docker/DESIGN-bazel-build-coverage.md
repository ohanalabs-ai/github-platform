# Design: build any Bazel repo into an image (devsecops-docker, `oci-build-cicd.yaml`)

| | |
|---|---|
| Status | **Proposed** (draft PR). Nothing in `oci-build-cicd.yaml` or `actions/oci/` changes in this PR. |
| Issue | https://github.com/ohanalabs-ai/github-platform/issues/82 |
| Builds on | https://github.com/ohanalabs-ai/github-platform/pull/83 (merged at 92fa97c): `builder: bazel` for a repo that already has a rules_oci target |
| In flight, not solved here | https://github.com/ohanalabs-ai/github-platform/pull/84 (SBOM coverage gate: the scan finds 0 packages in a rules_go image) and https://github.com/ohanalabs-ai/github-platform/pull/85 (`builder: nix`) |
| Examples (proof) | https://github.com/planeodev/bazel-nix-go-service-example, branch `feat/bazel-shapes-examples`: one directory per repo shape, each built and run locally |
| Vionix detection | https://github.com/ohanalabs-ai/vionix-codegraph-analyzer/pull/149 (Bazel analyzer PRD + ADR 0010) |

## 1. The question, and the short answer

The owner asked (2026-12-02):
- Can the platform build **any** Bazel repo?
- What are all the ways a Bazel repo produces something deployable?
- Does a Bazel repo always build a Docker image?
- If it does not, what must the platform supply to make one?

Short answer:

1. **No, most Bazel repos do not build an image.** Only shape **A**, a rules_oci `oci_image` or `oci_image_index`, hands the platform a finished OCI layout, and that is the one case PR 83 covers. Shapes **B** (rules_docker) and **C** (rules_img, Nix) also produce images, but through other rules. Many repos stop at a binary (shape **D**), keep a Dockerfile (shape **E**), or deploy nothing at all (shape **F**).
2. For shape D, the platform must supply four things: **a base image** (distroless, pinned by digest), **an entrypoint**, **a user** (65532) and **the packing of the Bazel output into a layer**. Which outputs to pack depends on the language: one file for Go, Rust and static C++; a deploy jar for Java; the launcher plus its runfiles tree for Python and Node.
3. The default packaging is **(i) post-build layering with crane, outside Bazel**. It needs no change in the repo and ships the bytes the repo's own `bazel build` produced. The alternative, **(ii) an injected overlay module**, was proven to build a *different* binary from a *different* dependency graph (§4.3).
4. **One new input covers most repos: `packaging`, default `auto`.** With discovery, a repo with one image target or one binary needs zero inputs, and a repo with one binary of a non-default kind needs one (§6).

## 2. What exists today

`oci-build-cicd.yaml` with `builder: bazel` does the following (`actions/oci/build.ts`):
- requires `MODULE.bazel` in `context`;
- runs `bazel build <bazel-image-target>` (default `//:image`) with a disk cache, a repository cache and `--lockfile_mode=error` when a lock is committed;
- finds the single output directory with `bazel cquery --output=files`;
- checks that it is an OCI layout whose platforms match the `platforms` input;
- runs `crane push` and checks that the pushed digest equals the layout's root digest.

Everything after the build, which is tags, attestations, SLSA, PR comments and cleanup, does not care how the layout was made. **So every new shape only has to produce an OCI layout on disk, and the rest of the pipeline stays as it is.** That is the main design constraint here: each new mode is a different `build` step that ends in the same `layout` output.

## 3. Taxonomy: how real Bazel repos produce deployable outputs

All licences and maintenance facts below were checked against the GitHub API and the release pages on 2026-12-02. There is no GPL-3 in any tool or rule set listed. §9 covers base-image packages.

### A. rules_oci image targets: supported

| | |
|---|---|
| Rules | `oci_image`, `oci_image_index`, from https://github.com/bazel-contrib/rules_oci (Apache-2.0, maintained, v2.3.5 released 2026-11-13). `oci_image_index(platforms = […])`, which builds the image once per platform without a hand-written transition, arrived in 2.2 (docs: https://github.com/bazel-contrib/rules_oci/blob/main/docs/image_index.md). |
| Output | A directory that is an OCI image layout (`oci-layout`, `index.json`, `blobs/`) |
| Platform supplies | Nothing beyond PR 83, except **discovery** when `bazel-image-target` is not given, and a **matrix** when there are several images |
| Discovery | `bazel query 'kind("oci_image_index", //...) + (kind("oci_image rule", //...) except deps(kind("oci_image_index", //...)))'`. The result is every index plus every stand-alone `oci_image`, but not the per-platform children an index consumes. Pitfall, proven in `bazel-multi-image/`: `kind()` is a regex over `"<rule> rule"`, so a bare `kind("oci_image", …)` also matches `oci_image_index`. |
| Examples | `bazel/` (one index, Bazel 7.7.3, rules_oci 2.0.1 with a hand-written transition) and `bazel-multi-image/` (two indexes, Bazel 9.3.3, rules_oci 2.3.5 with `platforms`) |

### B. rules_docker `container_image`: legacy, not supported

| | |
|---|---|
| Status | https://github.com/bazelbuild/rules_docker (Apache-2.0). The README says it is "maintained on an as-needed basis. Please see rules_oci … This repo was previously archived in Oct 2023, then unarchived Nov 2024". The last release is v0.26.0. It is WORKSPACE-only (`http_archive(name = "io_bazel_rules_docker" …)`), and it needs a Python toolchain plus a Docker toolchain. |
| Output | `container_image` outputs a `docker save` style tarball (`<name>.tar`) and a digest file. It is not an OCI layout. |
| Recommendation | **Do not support it as a first-class mode.** It cannot run on Bazel 9, which removed WORKSPACE, and its successor is documented at https://github.com/bazel-contrib/rules_oci/blob/main/docs/migrate_from_rules_docker.md. If a real repo needs it before migrating, the cheap bridge is `crane push <name>.tar`, because crane accepts a docker tarball. That would be a `bazel-image-format: docker-tarball` input on mode A, with no other change. That bridge is an open question (§10, Q3). |

### C. Other image rules

| Rule set | Status and licence | Output | Platform supplies |
|---|---|---|---|
| **rules_img**, https://github.com/bazel-contrib/rules_img | Apache-2.0, maintained, by Tweag, v0.3.27 released 2026-11-29. It supports Bzlmod and WORKSPACE, multi-platform through transitions, remote-cache-friendly layers and push from remote execution. | An image *manifest* with layer metadata. With "build without the bytes", the layer blobs need not be on disk, and its push and load are its own `bazel run` targets. | Mode A cannot assume an on-disk layout here. Either use its push target with the platform's credentials, or run its OCI-layout export and treat the result as A. **Not proven yet, so no example.** Recommend a follow-up example if a real repo uses it. |
| **Nix** `dockerTools` (nixpkgs, MIT), with **rules_nixpkgs**, https://github.com/tweag/rules_nixpkgs (Apache-2.0, v0.14.2 released 2026-11-27) | Maintained | `dockerTools.buildLayeredImage` gives a docker tarball. rules_nixpkgs supplies Nix-built *toolchains* to Bazel and does not build images. | That is `builder: nix` (PR 85) and the `bazel-nix` phase of #82. It is out of scope here. A Bazel repo that uses rules_nixpkgs toolchains but rules_oci images is still shape A. |
| **rules_apko**, https://github.com/chainguard-dev/rules_apko | Apache-2.0, maintained | A base-image layout from apk packages, used as `oci_image(base = …)` | Nothing. It is an input to A. |
| **rules_distroless**, https://github.com/bazel-contrib/rules_distroless | Apache-2.0, maintained, v0.11.2 | Debian-package layers, passwd and certs, used as tars in `oci_image` | Nothing. It is an input to A. |
| **`pkg_tar` plus external tooling**, from https://github.com/bazelbuild/rules_pkg (Apache-2.0, 1.3) | Maintained | A rootfs tar, which the repo's own script turns into an image | Treat the tar as a binary-only output (shape D, kind `pkg_tar`). The platform layers the tar as-is onto the base. This is the `bazel-binary-kind: tar` case. |

### D. No image target, only binaries: the platform packages them

Every row was checked against the rule's docs. Go, Java and Python were also proven end to end in the examples (§8). C/C++, Rust and Node are researched but have no example yet (§10, Q6).

| Kind (rule set, licence) | What to build | What the output is (`cquery --output=files`) | Default base, `nonroot`, pinned by digest | Entrypoint | Multi-arch |
|---|---|---|---|---|---|
| Go `go_binary` (https://github.com/bazel-contrib/rules_go, Apache-2.0, 0.65.0) | `<target>` | One file. With `pure = "on"` (no cgo), it is a static ELF. | `gcr.io/distroless/static-debian13` (`sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5`). For cgo, use `cc-debian13`. | `/usr/local/bin/<name>` | **Cross-compile**: `--platforms=linux_{amd64,arm64}` on one runner. This was proven on macOS for both Linux archs. |
| Go with cgo | `<target>` | A dynamic ELF linked against glibc | `gcr.io/distroless/cc-debian13` (`sha256:29ee70762214fe8190cea04ef1c0a84a8365879e047ce8f911ae5a5ab2355fa2`), or `base-debian13` (`sha256:7088bf1cdc94a65af4e0d5ad94518ed489a372dec1ece38ff4411c6c15fb5864`) if libstdc++ is not needed | the same | A cross-compile needs a hermetic C toolchain for the target (toolchains_llvm, https://github.com/bazel-contrib/toolchains_llvm, Apache-2.0, or hermetic_cc_toolchain, https://github.com/uber/hermetic_cc_toolchain, MIT). Otherwise use **a runner per arch**. |
| Java `java_binary` (https://github.com/bazelbuild/rules_java, Apache-2.0, 9.9.0) | **`<target>_deploy.jar`**, an implicit output that `bazel build <target>` does not build | One self-contained jar with `Main-Class` | `gcr.io/distroless/java21-debian13` (`sha256:128bd878463537eef7771b50fecf68faace9089f654a2d233f1c4f344e6817d9`) or `java25-debian13`, chosen to match `--java_runtime_version` | Keep the base's `["/usr/bin/java","-jar"]`. Set `cmd` to `/app/<name>_deploy.jar`. | **None needed.** The jar is the same on every arch: one layer appended to each platform of the base. JNI native deps are the exception. |
| Python `py_binary` (https://github.com/bazel-contrib/rules_python, Apache-2.0, 2.5.2) | `<target>` per platform | **The launcher plus `<name>.runfiles/`**: the sources, the pip deps and the hermetic CPython (python-build-standalone, https://github.com/astral-sh/python-build-standalone, MPL-2.0), selected by the *target* platform | `gcr.io/distroless/cc-debian13` (glibc only). Do not use `python3-debian13`, which brings GPL-3 `libreadline8t64` and a second Python that is never used. | `["/app/<name>.runfiles/_main/_<name>.venv/bin/python3", "/app/<name>"]`. Distroless has no `/usr/bin/env` for the launcher's shebang. | Per-platform build, without a per-arch runner. Pip wheels with native code are resolved per target platform by `pip.parse`. |
| C/C++ `cc_binary` (https://github.com/bazelbuild/rules_cc, Apache-2.0, 0.2.29) | `<target>` | A dynamic ELF, usually needing glibc and libstdc++. Shared libraries from `cc_library(linkstatic = False)` or `cc_import` are in the runfiles. | `cc-debian13`. If it is fully static (`-static`, or a musl or zig toolchain), use `static-debian13`. | `/usr/local/bin/<name>`, plus the runfiles with an `LD_LIBRARY_PATH` env (or rpath) if the binary has its own `.so`s | A hermetic cross toolchain (toolchains_llvm or hermetic_cc_toolchain, above), or a runner per arch. **The host's gcc is not hermetic and must not leak into the image.** |
| Rust `rust_binary` (https://github.com/bazelbuild/rules_rust, Apache-2.0, 0.75.0) | `<target>` | A dynamic ELF linked against glibc by default, or static with a `*-unknown-linux-musl` target | `cc-debian13` for glibc; `static-debian13` for musl | `/usr/local/bin/<name>` | rules_rust cross-compiles when a C linker for the target exists (the same toolchains as cgo). Otherwise use a runner per arch. |
| Node `js_binary` (https://github.com/aspect-build/rules_js, Apache-2.0, v3.6.1) | `<target>` per platform | The launcher plus `<name>.runfiles/` (`node_modules` and the Node toolchain). **The default launcher is a bash script** (`js_image_layer.bzl` documents a newer JavaScript launcher). | With the bash launcher: a glibc base that has bash. That is not distroless, so it is an owner decision (§10, Q5). With the JS launcher: `gcr.io/distroless/nodejs24-debian13` (`sha256:8beef58914f2d015cc01f24e8b004761363b7613163049cb7b751eb475cfe5a7`). | The launcher path. `workdir` must be the runfiles root, as rules_js documents in `js_image_layer`. | Per-platform build. rules_js picks the Node toolchain for the target. |
| `pkg_tar` (rules_pkg) | `<target>` | One tar: a ready rootfs fragment | `static-debian13`, or the `base-image` input | Required as an input (`entrypoint`), because there is nothing to infer it from | Whatever the repo built |

The same for every kind:
- **Discovery:** `bazel query 'kind(".*_binary rule", //...) except attr(testonly, 1, //...)'`. It is used only when exactly one result is not a test or tool target. Otherwise the platform fails and asks for `bazel-binary-target`. A repo with several binaries, of which only one is the service, is common, so a guess would be wrong.
- **Output path:** `cquery --output=files <target> --platforms=<p>`. **Bazel 9 and rules_go reuse the same output path for every target platform** (`bazel-out/darwin_arm64-fastbuild[-ST-…]/bin/…` for both amd64 and arm64, observed in every example). The platform must copy or pack the output after *each* per-platform build, before it builds the next one.
- **Runfiles:** symlinks into the execroot and the source tree are absolute and must be dereferenced. Relative links that stay inside the tree, like rules_python's venv `bin/python3`, must stay links. Proven in `bazel-py-binary-only/`.
- **User:** `65532:65532` (`nonroot`), the uid every `:nonroot` distroless tag runs as. Port: none unless given (`exposed-ports` input).
- **Platform targets:** if the repo defines none, the platform passes generic ones. rules_go ships `@rules_go//go/toolchain:linux_{amd64,arm64}`, and for the others the platform injects two `platform()` targets through `--inject_repository` (Bazel ≥ 8, https://github.com/bazelbuild/bazel/releases/tag/8.0.0). On Bazel 7 the platform needs the repo's own `platform()` targets or a `--platforms` input.

### E. A Dockerfile that consumes Bazel outputs

The repo keeps a Dockerfile that `COPY`s a binary Bazel built. It does not run Bazel inside Docker. `docker-multiarch-cicd.yaml` cannot build it today, because a fresh checkout has no Bazel outputs and the `COPY` fails.

| Option | How | Verdict |
|---|---|---|
| **E1: `oci-build-cicd.yaml` with `packaging: dockerfile`** | The existing Bazel step (per platform, cached) stages `dist/linux_<arch>/<name>`. Then `docker buildx build --platform … --output type=oci,dest=…,rewrite-timestamp=true` runs with `SOURCE_DATE_EPOCH` set to the commit time. The result is an OCI layout, and the existing push, tag and attest path takes over. | **Recommended.** It keeps one pipeline and one Bazel cache. Proven reproducible: two runs gave index `sha256:a3971dee…` (`bazel-dockerfile/`). |
| E2: `docker-multiarch-cicd.yaml` with a `pre-build-command` | A shell command before `bake` stages `dist/` | Not recommended. Bazel's toolchain and cache handling would have to be copied into the Docker workflow, and the "no bash logic" rule makes a free-form command input a smell. |

**The staging contract is the platform's convention:** `<dockerfile-stage-dir, default dist>/linux_${TARGETARCH}/<binary basename>`. The Dockerfile reads it with `ARG TARGETARCH` and `COPY dist/linux_${TARGETARCH}/server …`. The compose file stays valid for local `docker compose build` once `dist/` is staged. Vionix can detect the shape statically: a Dockerfile `COPY`/`ADD` from `bazel-bin/`, `bazel-out/` or the stage dir, in a directory that has `MODULE.bazel` or `WORKSPACE`.

### F. Non-deployable repos: libraries and tests only

The platform builds and tests, and **produces no image**. "Success" means all of the following:
1. `bazel build //...` passes with `--lockfile_mode=error`.
2. `bazel test //...` passes. The JUnit XML under `bazel-testlogs/**/test.xml` goes to `actions/test/junit-report`, the existing devsecops-test product.
3. With `packaging: none`, no image job runs and no registry write happens. The run summary says `no deployable: library/test-only (packaging: none)`.

`auto` mode chooses F when discovery finds **no image target and no binary target**. In that case it warns (it does not fail), so a library repo gets CI, and the image jobs are skipped with an explicit reason. A repo that has a binary but should not ship it sets `packaging: none`.

### G. Cross-cutting concerns

| Concern | Today (PR 83) | Proposal |
|---|---|---|
| **WORKSPACE vs Bzlmod** | Requires `MODULE.bazel` | Accept `WORKSPACE`/`WORKSPACE.bazel` without `MODULE.bazel` **only if `.bazelversion` is ≤ 8.x**. Fail on 9.x, which removed WORKSPACE (https://github.com/bazelbuild/bazel/releases/tag/9.0.0), and when there is no `.bazelversion`. Without a lock, the cache key hashes `WORKSPACE`. Proven in `bazel-workspace-legacy/`, where Bazel 9 also *writes an empty `MODULE.bazel` and a lock* into the checkout. |
| **`.bazelversion`** | bazelisk reads it, and the download is SHA-256-verified | Make it **required**: fail without it. A missing file makes bazelisk pick "latest", so the build changes under the repo. |
| **`.bazelrc` configs** | `bazel-args` (one flag per line) | Add a `bazel-config` input (csv, e.g. `ci`) that becomes `--config=ci` on build, cquery and info. Keep `bazel-args` for the rest. The platform also passes `--bazelrc=<platform>.bazelrc`, which it owns, for its own flags (cache, color, lockfile) instead of a long argv. |
| **Remote cache / RBE** (BuildBuddy, https://github.com/buildbuddy-io/buildbuddy, MIT outside its `enterprise/` directory; bazel-remote, https://github.com/buchgr/bazel-remote, Apache-2.0) | Not supported. actions/cache holds `--disk_cache`. | **Opt-in** through `bazel-remote-cache: <grpcs URL>`. The API key comes from Vault through `actions/secrets/vault` (GitHub OIDC), and it is written to a `--bazelrc` file with mode 0600, never to argv (`--remote_header=x-buildbuddy-api-key=…` on argv would show in `ps` and in Bazel's own logs). It is off by default. Remote *execution* (`--remote_executor`) is a separate opt-in, because it changes the trust boundary: the repo's actions run on a third party's machines. |
| **`--lockfile_mode`** | `error` when the lock exists, otherwise a warning | Keep it. For mode D the overlay strategy (ii) cannot honour the repo's lock (§4.3), which is one more reason (i) is the default. |
| **Monorepos with many images** | One target per call, plus `image-name-suffix` | A `discover` job emits a matrix of `{target, suffix}`. The default suffix is the package path with `/` turned into `-` (`//api:image` becomes `api`). The `bazel-targets` input overrides it (`//api:image=api`, one per line). The existing concurrency group already includes the target. Proven in `bazel-multi-image/`. |
| **Private registries / fetch credentials** | None | Two different things. (1) Base images that rules_oci `oci.pull` fetches go through Bazel's credential helper (`--credential_helper=<host>=<path>`, rules_oci's credential-helper example). The platform supplies a helper that reads a short-lived token, for GHCR the job's `GITHUB_TOKEN` with `packages: read`. (2) Mode D's own base pulls go through crane and the docker config the job already logs in with. Private BCR mirrors and `http_archive` hosts: `--registry=` and `--downloader_config` from a platform-owned `.bazelrc`. Never put tokens in `bazel-args`. |
| **Stamping** | Not stamped (reproducible digests) | Keep `--nostamp` as the default. That is what makes the bit-identical digest of PR 83 possible. Labels such as `org.opencontainers.image.revision` are better added *outside* the build, as an annotation on the index at push time. `--stamp` with `--workspace_status_command` is an opt-in (`bazel-stamp: true`) for repos whose binaries print their version. It breaks cache hits across commits by design. |
| **SBOM** | The scan finds 0 packages in a rules_go binary (https://github.com/ohanalabs-ai/github-platform/pull/84) | Out of scope here; that PR owns it. Two facts for it: in mode D the *platform* builds the image, so it can write the SBOM from Bazel's own graph (for example `bazel mod graph`, or the Vionix `pkg:bazel` SBOM from https://github.com/ohanalabs-ai/vionix-codegraph-analyzer/pull/149) and attach it. And the base layer is cataloged from its dpkg `status.d`, which works today. |

## 4. Packaging strategies for shape D

### 4.1 (i) Post-build packaging outside Bazel: crane layering, the default

This is the ko and `crane append` model: https://github.com/ko-build/ko (Apache-2.0) and https://github.com/google/go-containerregistry (Apache-2.0, crane v0.22.1, already pinned in `actions/oci/tools.ts`). Per platform it does five things:
1. `bazel build <target> --platforms=<p>`, using the cache and lock that already exist;
2. `cquery --output=files`, then copies the result out (the output path is reused, §3 D);
3. writes **one reproducible layer tar**: uid/gid 0, mtime 0, sorted entries, the runfiles symlink rule. In CI this is TypeScript on Node built-ins, about 80 lines of ustar/pax writer, and needs no npm. The contract it must meet is in §4.4.
4. `crane append --platform <p> -b <base>@<digest> -f layer.tar`, then `crane mutate --entrypoint … --user 65532:65532`;
5. pushes each per-platform image by digest (`crane append` pushes as it goes), then `crane index append -m <amd64@digest> -m <arm64@digest>` builds the index. The tag, verify and attest steps that already exist take over from the index digest. The only change to the existing contract is that mode D's `build` step outputs the digest of a pushed index, not an on-disk layout. `crane append -o` writes a docker tarball, not an OCI layout. Staging through a layout would need extra code for no gain.

### 4.2 (ii) An injected Bazel overlay: a generated wrapper module

The platform writes a throwaway root module outside the checkout that wraps the repo's target with rules_oci:

```starlark
# MODULE.bazel (generated by the platform)
module(name = "platform_oci_overlay")
bazel_dep(name = "go_binary_only")                       # the repo's module name, from its MODULE.bazel
local_path_override(module_name = "go_binary_only", path = "<checkout>/<context>")
bazel_dep(name = "rules_oci", version = "2.3.5")
bazel_dep(name = "rules_pkg", version = "1.3.0")
bazel_dep(name = "platforms", version = "1.1.0")
oci = use_extension("@rules_oci//oci:extensions.bzl", "oci")
oci.pull(name = "base", image = "gcr.io/distroless/static-debian13",
         digest = "sha256:8ce6dd87…", platforms = ["linux/amd64", "linux/arm64/v8"])
use_repo(oci, "base", "base_linux_amd64", "base_linux_arm64_v8")
# BUILD.bazel: pkg_tar(srcs = ["@go_binary_only//:server"]) → oci_image(base = "@base") → oci_image_index(platforms = …)
```

Other injection mechanisms were considered:
- `--override_module` only *replaces* a module the graph already has, so it cannot add rules_oci.
- `--inject_repository` (Bazel ≥ 8) adds a repository, but that repository sees only the root module's dependencies. A binary-only repo has no rules_oci for it to load.
- Editing the repo's `MODULE.bazel` in CI invalidates its lock, which conflicts with `--lockfile_mode=error`.

So the wrapper root module is the only clean form of (ii).

### 4.3 Evidence and trade-offs

Both strategies were run on the same repo (`bazel-go-binary-only/`, 2026-12-02), and both images return `ok` on amd64 and arm64.

| | (i) crane layering | (ii) overlay module |
|---|---|---|
| Repo changes | None | None |
| **Same bytes as the repo's own build** | **Yes.** It is the output of the repo's own `bazel build`. | **No.** The arm64 binary was `b817ac7f…`, against `ba396c71…` from the repo's own build. |
| **Honours the repo's `MODULE.bazel.lock`** | **Yes** (`--lockfile_mode=error`) | **No.** The wrapper is the root module, so the repo's lock is ignored. Adding rules_oci moved `bazel_skylib` from 1.8.2 to 1.9.0. The repo's root-only directives (`single_version_override`, `git_override`, its `.bazelrc`) are also ignored. |
| Reproducible | Yes. Two runs gave index `sha256:856a3c78…` both times. | Yes, given the wrapper's own lock, which github-platform would have to own and refresh |
| Hermetic | The build is hermetic. The packaging is a small, deterministic, tested TS function. | All in Bazel |
| Cache | Bazel caches the binary; layering takes seconds | Bazel caches everything, including layers |
| SBOM | The platform knows exactly what it put in the layer | The same, but the dependency graph is the wrapper's, not the repo's |
| Language coverage | Any kind whose output is a file or a runfiles tree | Needs a layer rule per language (`pkg_tar`, aspect `py_image_layer` from https://github.com/aspect-build/rules_py, `js_image_layer`) and a module name to depend on |
| Large runfiles (Python, Node) | One big layer: 258–281 MB for the Python example, mostly the unstripped hermetic interpreter | **Better.** `py_image_layer` and `js_image_layer` split the interpreter, the third-party deps and the app into separately cached layers. |

**Recommendation:** use **(i) for every D kind**. Keep (ii) in reserve for one case, *Python and Node images whose layer size matters*. Even there, the right fix is for the repo to adopt `py_image_layer`/`js_image_layer` itself, which turns it into shape A. Vionix can recommend that in a PR (see the owner's "recommendations as PRs" rule) rather than have the platform inject it.

### 4.4 The layer-writer contract: golden vectors, with Python as the reference

The layer writer is the one new piece of logic in mode D, and it decides the image digest. It lives in the platform, never in a customer repo. Shape D's promise is that a repo with only a `*_binary` needs no packaging code.

| File | Role |
|---|---|
| [`proof/oci_layer.py`](proof/oci_layer.py) | **The reference implementation and test-vector generator.** Python standard library only. **It never runs in CI**, so the policy that all Actions logic is TypeScript holds. The example repos' README proofs fetch it at a pinned commit and check its sha256, so they need no copy of their own. |
| [`proof/vectors.json`](proof/vectors.json) | **The golden vectors.** Each is DEST=SRC[:MODE] arguments plus the inputs, mapped to the expected layer `tar_sha256`. There are two sections. *Synthetic* (6) are fixtures fully described in the file: explicit and default modes, a relative symlink inside the tree (kept), an absolute symlink (dereferenced), a relative symlink that escapes the tree (dereferenced), and a path over 100 bytes (pax header). *Recorded* (5) are the real Bazel outputs of the examples: Go amd64/arm64, the Java deploy jar, WORKSPACE Go, and the Python runfiles with 1833 entries and one kept link. These are identified by input sha256 and were re-checked with the moved file. |

The contract for the TypeScript writer in `actions/oci/`, which is built after this design is approved:
- `actions/oci/layer.test.ts` builds every synthetic fixture and must produce each `tar_sha256` **byte for byte**.
- The recorded vectors are checked in a CI job of the example repo, where the Bazel outputs exist.
- The byte format is the one the docstring of `oci_layer.py` specifies:
  - ustar headers;
  - a pax `x` header only when a name does not fit ustar;
  - uid, gid and mtime all 0, with empty uname and gname;
  - sorted entries and emitted parent directories;
  - padding to 10240-byte records.
- A deliberate format change means regenerating the vectors with `python3 -I proof/oci_layer.py --vectors` in a reviewed PR, which changes every image digest. It must never be a silent TypeScript edit.

## 5. The minimum configuration

### 5.1 Inputs: new ones marked ★, existing ones unchanged

| Input | Default | Used by | Meaning |
|---|---|---|---|
| ★ `packaging` | `auto` | all | `auto` \| `image` (A) \| `binary` (D) \| `dockerfile` (E) \| `none` (F). `auto` discovers (§5.2). |
| `bazel-image-target` | `//:image` today; ★ becomes `""`, meaning discover | A | Unchanged meaning. An explicit value skips discovery, and `//:image` keeps working. |
| ★ `bazel-targets` | `""` | A (matrix) | One `target[=suffix]` per line. It overrides discovery for monorepos, and each line is one matrix leg. |
| ★ `bazel-binary-target` | `""`, meaning discover | D, E | The binary to package. Required when discovery finds more than one. |
| ★ `bazel-binary-kind` | `""`, meaning from `bazel query 'kind(…)'` | D | `go` \| `go-cgo` \| `java` \| `python` \| `cc` \| `rust` \| `node` \| `tar`. It picks the default base, entrypoint and output rule. It is only needed when the rule kind is a macro the query cannot see through (for example a company `my_go_binary`). |
| ★ `base-image` | per kind (§3 D), always `@sha256` | D | Overrides the base. **A tag without a digest is refused.** |
| ★ `entrypoint` / ★ `exposed-ports` / ★ `env` | inferred / none / none | D | `entrypoint` is required only for `tar`. `env` covers needs like `JAVA_TOOL_OPTIONS` or `LD_LIBRARY_PATH`. |
| ★ `bazel-config` | `""` | all | csv. Each value becomes `--config=<x>`. |
| `bazel-args` | `""` | all | Unchanged |
| ★ `bazel-remote-cache` | `""` (off) | all | A grpcs URL. Its credentials come from Vault through `actions/secrets/vault` (GitHub OIDC). The role and path input names follow whatever that action already takes. |
| ★ `bazel-stamp` | `false` | all | `--stamp`, using the repo's `--workspace_status_command` from its `.bazelrc` |
| ★ `dockerfile` / ★ `dockerfile-stage-dir` | `Dockerfile` / `dist` | E | The Dockerfile path relative to `context`, and the staging root (`<dir>/linux_<arch>/<basename>`) |
| `context`, `platforms`, `image-name-suffix`, `registry`, … | unchanged | all | `platforms` now also *drives* D and E: one Bazel build per entry. In A it is still a check. |

### 5.2 `packaging: auto`, in order

1. `bazel-targets` or `bazel-image-target` is set: **A**.
2. `bazel query` finds root image targets (§3 A): **A**, with one matrix leg per target.
3. `<context>/<dockerfile>` exists **and** it `COPY`/`ADD`s from `<dockerfile-stage-dir>/`, `bazel-bin/` or `bazel-out/`: **E**. A Dockerfile that does not reference Bazel outputs stays the job of `docker-multiarch-cicd.yaml`, and `auto` says so and stops.
4. `bazel-binary-target` is set, or discovery finds **exactly one** non-test `*_binary`: **D**.
5. More than one binary: **fail** with the list of binaries and the one input that fixes it.
6. Nothing: **F**, with a warning, no image jobs and the build plus tests still run.

### 5.3 Decision table: repo shape, then mode, then inputs

| Repo shape | Example dir | Mode | Inputs the caller sets |
|---|---|---|---|
| One `oci_image_index` at `//:image` | `bazel/` | A | **none** |
| One image target somewhere else (`//cmd/api:img`) | — | A | **none** (discovered), or `bazel-image-target` |
| Several image targets | `bazel-multi-image/` | A, matrix | **none**: suffixes from package paths. `bazel-targets` sets custom names. |
| rules_docker `container_image` | — | not supported (B) | Migrate. The optional bridge is in §10 Q3. |
| rules_img, or a Nix image | — | C (follow-up) / `builder: nix` | — |
| One `go_binary`, `pure = "on"` | `bazel-go-binary-only/` | D | **none** |
| One `java_binary` | `bazel-java-binary-only/` | D | **none** (the deploy jar is implied) |
| One `py_binary` | `bazel-py-binary-only/` | D | **none** |
| Several binaries, one of them the service | — | D | **`bazel-binary-target`** |
| cgo or `cc_binary` or `rust_binary` with glibc | — | D | **none** (the base is `cc`), or `base-image` |
| A macro hiding the rule kind | — | D | `bazel-binary-target` + `bazel-binary-kind` |
| Bazel binary plus a Dockerfile that `COPY`s it | `bazel-dockerfile/` | E | **none**, or `bazel-binary-target` if several |
| Library or tests only | — | F | **none** (warning), or `packaging: none` to make it explicit |
| WORKSPACE only, Bazel ≤ 8 | `bazel-workspace-legacy/` | the same as its shape | **none** |
| Needs `--config=ci` | — | any | `bazel-config: ci` |
| Uses BuildBuddy | — | any | `bazel-remote-cache` + Vault role/path |

## 6. What to build in github-platform, in order

Each step is one PR on `oci-build-cicd.yaml` and `actions/oci/`, with `lib.test.ts` coverage, a run in the example repo, and Jira lifecycle. The order is set by value per effort, and by what the later steps depend on.

1. **Discovery and `packaging` (A only).** The `discover` step runs the root-image query, and the `bazel-image-target` default becomes "discover". It also makes `.bazelversion` required. Caller: `bazel/`, with zero inputs.
2. **Matrix (A, many).** A `discover` job, then the existing jobs over `strategy.matrix`, with the suffix rule and `bazel-targets`. Caller: `bazel-multi-image/`.
3. **Mode D (i), Go and Java first.** The TS layer writer, which must pass `proof/vectors.json` (§4.4), per-platform build and copy, crane append/mutate, and an index into a layout. Per-kind defaults: a table in `actions/oci/lib.ts`, with base digests pinned in one place and updated by the upstream-release-watch capability. Callers: `bazel-go-binary-only/` and `bazel-java-binary-only/`.
4. **Mode D, Python** (the runfiles symlink rule and the venv entrypoint check). Caller: `bazel-py-binary-only/`.
5. **Mode E** (staging contract plus `buildx --output type=oci`). This needs Docker on the runner, which the docker-multiarch runner already has. Caller: `bazel-dockerfile/`.
6. **Mode F** (`packaging: none`, and `bazel test //...` with the JUnit report).
7. **Cross-cutting:** `bazel-config`, the platform `.bazelrc`, the credential helper for private bases, then `bazel-remote-cache` through Vault, then `bazel-stamp`.
8. **WORKSPACE on Bazel ≤ 8** (the guard and the cache key). Caller: `bazel-workspace-legacy/`.
9. Later, when a real repo needs them: C/C++, Rust and Node examples and kinds, rules_img, and the rules_docker bridge.

SBOM (PR 84) and Nix (PR 85) proceed in parallel. Step 3 should hand PR 84's gate the layer contents it wrote.

## 7. What Vionix needs to detect each shape

These are static facts, readable without executing Starlark. That is Level 1 of https://github.com/ohanalabs-ai/vionix-codegraph-analyzer/pull/149, and it closes its gap NL5, which notes that Level 1 finds `oci.pull` repos but not `oci_image` targets.

| Shape | Static signal |
|---|---|
| Module root | `MODULE.bazel` (Bzlmod) or `WORKSPACE`/`WORKSPACE.bazel`, plus `.bazelversion`. WORKSPACE with `.bazelversion` ≥ 9 is a finding. |
| A | `bazel_dep(name = "rules_oci")`, plus a `load("@rules_oci//oci:defs.bzl", …"oci_image"…)` and a call in a BUILD file. Record the target label for each call. A macro that wraps the call (like `bazel-multi-image/image.bzl`) needs the `.bzl` followed, or the label stays unknown. Level 2's `bazel query` resolves it. |
| B | `io_bazel_rules_docker` in WORKSPACE, or `load("@io_bazel_rules_docker//…")`: a finding that recommends migrating to rules_oci |
| C | `bazel_dep(name = "rules_img")`, or rules_nixpkgs plus a `flake.nix` |
| D | No A/B/C, and one or more `load("@rules_go//go:def.bzl", "go_binary")` (or java, py, cc, rust, js) calls. Record the kind, and for Go whether `pure`/`cgo` is set. |
| E | A Dockerfile in or under the module root that `COPY`/`ADD`s from `dist/`, `bazel-bin/` or `bazel-out/` |
| F | None of the above, and test rules present |
| Cross-cutting | `.bazelrc` `build:ci` configs, `--remote_cache`/`--bes_backend` lines (which signal BuildBuddy), `--workspace_status_command`, and a committed `MODULE.bazel.lock` |

Vionix output feeds the onboarding PR the platform opens: the caller file with the inputs from §5.3 filled in.

## 8. Examples and local proof

Branch `feat/bazel-shapes-examples` of https://github.com/planeodev/bazel-nix-go-service-example. Each directory's README has the exact commands.

All proofs ran on 2026-12-02, on macOS arm64 with Docker 29.5.2, bazelisk and crane v0.22.1. Each ran twice, both runs gave identical digests, and `/healthz` returned `ok` on linux/amd64 and linux/arm64 as user 65532.

| Dir | Bazel | Artifact proven | Image index |
|---|---|---|---|
| `bazel-go-binary-only/` | 9.3.3 | static ELF amd64 `b400d45d…`, arm64 `ba396c71…` | (i) `sha256:856a3c783d230186fe0eca4c15fd631bad346f5ca1ea1107cdc74c776cda9a09`; (ii) `sha256:4018f4718da3ed5503b79f27b8bca1335059948217e183a5b2d7c88b9fcadb42` |
| `bazel-java-binary-only/` | 9.3.3 | `server_deploy.jar` `6fc93da3…`, `Main-Class: dev.planeo.healthz.Server` | `sha256:aa229a27f7bcbee222b06a115c2433dd811388d4080cf0cc2e195060c3d246f4` |
| `bazel-py-binary-only/` | 9.3.3 | launcher plus runfiles with the Linux CPython 3.13 (258/281 MB layers) | `sha256:d318ccdf12762e1cf4ba4dce2aaf50f4c9d3a260a16a83ea5c2a304740dd419e` |
| `bazel-dockerfile/` | 9.3.3 | `dist/linux_{amd64,arm64}/server` | `sha256:a3971dee5d929ad6dd75b2538fb5c213c66db4a48fecf05aebbd71aebc43f37e` |
| `bazel-multi-image/` | 9.3.3 | the discovery query returns `//api:image` and `//worker:image` | api `sha256:0f7df7fd73a71d316900f31a8405d8d1c6664d8424daa073277fc87c49ac1bbe`, worker `sha256:5c1f8c5e73f0ed5d8e29320baa38357214efe6e7c5404818f0d0006dbb381c1f` |
| `bazel-workspace-legacy/` | 7.7.3 | static ELF from WORKSPACE-only rules_go. On 9.3.3 the build fails, as expected. | `sha256:274d88a67aa12c147e1b9a0cca4063b5b459cd4b97406cff9f8771137ab9766e` |

Every Bzlmod example builds with `--lockfile_mode=error` against its committed lock.

## 9. Licences

| Component | Licence |
|---|---|
| Bazel, bazelisk, rules_oci, rules_go, rules_java, rules_python, rules_cc, rules_rust, rules_js, rules_pkg, rules_img, rules_distroless, rules_apko, rules_nixpkgs, aspect rules_py, toolchains_llvm, ko, go-containerregistry/crane, distroless (build files), bazel-remote | Apache-2.0 |
| hermetic_cc_toolchain; BuildBuddy outside `enterprise/`; nixpkgs | MIT |
| python-build-standalone (the hermetic CPython; it uses libedit, not GNU readline: `docs/quirks.rst`) | MPL-2.0 |
| rules_docker | Apache-2.0 (maintained as needed; not recommended) |

**Base-image packages are a separate question**, because distroless ships Debian packages. These were read from each image's `/var/lib/dpkg/status.d`:
- `static-debian13` has no GPL-3 package: ca-certificates, media-types, tzdata, netbase, base-files.
- `cc-debian13` and `java21-debian13` carry `libgcc-s1` and `libstdc++6`, which are GPL-3 *with the GCC Runtime Library Exception*.
- `python3-debian13` adds **`libreadline8t64` (GPL-3+), with no exception**. That is why the Python default here is `cc-debian13`.

See Q1.

## 10. Open questions for the owner, each with a recommendation

1. **Does "never GPL-3" cover runtime packages inside base images?** `libgcc-s1` and `libstdc++6` in `distroless/cc`, `java` and `python3` are GPL-3 with the GCC Runtime Library Exception, which exists so that linking against them does not make the application GPL. *Recommendation:* the rule applies to code we depend on or ship as ours. GCC-runtime-exception libraries are allowed in bases. Plain GPL-3 packages with no exception (`libreadline8t64`) are refused: choose a base without them, as the Python default does. The SBOM licence gate (PR 84's follow-up) enforces it.
2. **Default packaging for shape D: (i) or (ii)?** *Recommendation:* (i), crane layering. It is the only one that ships the repo's own bytes under the repo's own lock (§4.3 evidence). Keep (ii) as a documented recommendation-PR for Python and Node size, not as a platform mode.
3. **rules_docker repos: bridge them or refuse them?** *Recommendation:* refuse with a migration message, and add the `docker-tarball` bridge (`crane push <name>.tar`) only when a real repo asks. It is WORKSPACE-only, so it dies with Bazel 9.
4. **When discovery finds several binaries: fail or pick?** *Recommendation:* fail, listing the binaries and the one input to set. A guess builds the wrong service.
5. **Node with rules_js's bash launcher needs bash in the base, and distroless has none.** Allow a non-distroless base, or require the JS launcher? *Recommendation:* require the JS launcher on `distroless/nodejs24`, or the repo's own `js_image_layer` (shape A). Do not ship a bash base by default.
6. **Prove C/C++, Rust and Node with examples now, or when a repo needs them?** *Recommendation:* when a repo needs them. Go, Java and Python cover the patterns: one file, one arch-independent file, and a runfiles tree. C/C++ and Rust are the one-file pattern plus a C toolchain, and Node is the runfiles pattern.
7. **Remote cache and RBE (BuildBuddy): allowed at all, and who holds the key?** *Recommendation:* allow the remote *cache* opt-in, with the key in Vault through OIDC and never on argv. Treat remote *execution* as a separate opt-in: it is a third party running our build actions, so it needs a named owner approval per repo.
8. **WORKSPACE support beyond Bazel 8?** *Recommendation:* no. Support it on Bazel 7 and 8 for build and package only, and open a Vionix recommendation PR to migrate to Bzlmod.
9. **Stamping by default?** *Recommendation:* no. Unstamped builds give the bit-identical digests that PR 83 proved, and the commit goes into index annotations at push time instead.
10. **Base-image digests: who updates them?** *Recommendation:* one table in `actions/oci/lib.ts`, updated by a Dependabot-style PR from the existing upstream-release-watch capability, so a base bump is a reviewed change and never a floating tag.
