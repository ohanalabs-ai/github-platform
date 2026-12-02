# Design: build any Bazel repo into an image (devsecops-docker, `oci-build-cicd.yaml`)

| | |
|---|---|
| Status | **Proposed, rev. 2** (draft PR). The owner gave LGTM on rev. 1 (https://github.com/ohanalabs-ai/github-platform/pull/86#issuecomment-7340658150) and answered every open question in session on 2026-12-02 (§17). Rev. 2 folds in those decisions and the egm-review (§18). `oci-build-cicd.yaml` and `actions/oci/` do not change in this PR. |
| Issue | https://github.com/ohanalabs-ai/github-platform/issues/82 |
| Builds on | https://github.com/ohanalabs-ai/github-platform/pull/83 (`builder: bazel`), https://github.com/ohanalabs-ai/github-platform/pull/84 (SBOM app-package gate, arm64/v8), https://github.com/ohanalabs-ai/github-platform/pull/85 (`builder: nix`, the `IMAGES` push-by-digest contract). All three are merged. |
| Proof | https://github.com/planeodev/bazel-nix-go-service-example/pull/5 (branch `feat/bazel-shapes-examples`): one directory per repo shape, each built, packed, pushed by digest and run locally |
| Reference layer writer | [`proof/oci_layer.py`](proof/oci_layer.py) and its golden vectors [`proof/vectors.json`](proof/vectors.json) (§7) |
| Vionix | https://github.com/ohanalabs-ai/vionix-codegraph-analyzer/pull/149 (Bazel analyzer PRD); see §14 |

## 0. Terms

| Term | Meaning here |
|---|---|
| **github-platform** / **the workflow** | `ohanalabs-ai/github-platform` and its reusable `oci-build-cicd.yaml`. Rev. 1 said "the platform", which collided with Bazel's word below. |
| **target platform** | A Bazel `platform()`, for example `//:linux_arm64`: the OS and CPU a build is *for*. The OCI string `linux/arm64` maps to it (§10.4). |
| **shape** | What a repo has: A (an image rule), D (only binaries), E (a Dockerfile over Bazel output), F (no deployable). The letter is fixed by the repo. |
| **`packaging`** | The input that picks how the workflow turns a shape into an image: `image` (A), `binary` (D), `dockerfile` (E), `none` (F), or `auto`. |
| **strategy (i) / (ii)** | The two ways to package a binary: (i) layer it outside Bazel, which is chosen; (ii) wrap it in Bazel with a generated module, which is rejected (§4). |
| **kind** | The Bazel rule kind of a target, as `bazel query` reports it (`go_binary`, `oci_image`, …) |
| **runfiles** | The `<exe>.runfiles/` tree Bazel builds next to an executable: its data files, libraries and, for Python and Node, the interpreter |
| **root module** | The Bzlmod module whose directory `bazel` runs in. Only its `MODULE.bazel.lock` and overrides count. |
| **untrusted job** | A job that runs the repo's Bazel code: BUILD files, `.bzl`, repository rules, `.bazelrc` |

## 1. The question, the answer, goals

The owner asked (2026-12-02):
- Can the workflow build **any** Bazel repo?
- Does a Bazel repo always build an image?
- If not, what must the workflow supply?

**Answer.** Only shape A hands over a finished image. For shape D (only binaries), the workflow supplies four things:
- a **base image**: distroless, pinned by digest;
- an **entrypoint**;
- a **user**: 65532;
- **one reproducible layer** written from the Bazel output.

What goes in the layer depends on the kind:
- one file for Go, C/C++ and Rust;
- one architecture-independent jar for Java;
- an executable plus its runfiles tree for Python and Node.

All six languages are proven end to end (§15).

**Goals**
- One reusable workflow covers A, D, E and F.
- Most repos set zero inputs, and the rest set one (§12).
- Several images or binaries per repo work the way docker-compose services do (§9).
- Image digests are reproducible.
- The image holds the bytes the repo's own `bazel build` produced.

**Non-goals (this version)**
- rules_docker (refused, §3 B).
- rules_img and Nix images (C: Nix is `builder: nix`).
- Platform-managed remote cache or remote execution (owner decision 7).
- WORKSPACE on Bazel 9 or later (owner decision 8).
- Library-only CI beyond build and test. Mode F reports and stops; a fuller test product is separate.
- A runner per architecture: every D build is a hermetic cross-build on one runner (§10.5).

## 2. What exists today (main at `bdaaa7b`)

| Fact | Where |
|---|---|
| `builder: bazel` builds `bazel-image-target` (**default `//:image`**) with **one** `bazel build`, without `--platforms`. `cquery --output=files` finds the OCI layout, and `push.ts` pushes it and checks that the pushed digest equals the layout's root digest. | `actions/oci/build.ts`, `push.ts` |
| `builder: nix` builds one image archive **per platform in a separate job with `permissions: contents: read`**, uploads it as an artifact, and the push job pushes each archive **by digest** (`IMAGES` = JSON `[{archive, platform, digest}]`) and then runs `crane index append`. No per-arch tag is ever written. | `oci-build-cicd.yaml` (`nix-image`), `push.ts` |
| A missing `.bazelversion` is **not** an error. `tools.ts` falls back to `DEFAULT_BAZEL = "9.3.3"` with a warning. `BAZEL_SHA256` pins 7.x and 9.x but has no 8.x entry, so an 8.x download is checked against the checksum Bazel publishes next to it. | `actions/oci/tools.ts` |
| A context without `MODULE.bazel` is refused. With a committed lock, the build runs `--lockfile_mode=error`, and `bazel-args` lines are appended after that flag. | `build.ts` |
| **No `--nostamp` is passed.** A repo whose `.bazelrc` sets `build --stamp` is stamped today. | `build.ts` `bazelFlags()` |
| The SBOM gate counts **application** packages (purl types golang, npm, pypi, maven, cargo, …), not deb packages (`sbom-min-app-packages`, default 1). `linux/arm64/v8` counts as `linux/arm64`. | `sbom.ts`, `lib.ts` (PR 84) |

The constraint that shapes this design: **every new mode ends in the build contract §5 defines.** Push, tags, SBOM, attestation, SLSA and cleanup then work unchanged.

## 3. Taxonomy: how Bazel repos produce deployable outputs

All licences and maintenance facts were checked against the GitHub API and the release pages on 2026-12-02. §16 has the licence table.

### A. An image rule in the repo: supported, discovery and matrix added

| | |
|---|---|
| Rules | `oci_image` and `oci_image_index` from https://github.com/bazel-contrib/rules_oci (Apache-2.0, v2.3.5). `oci_image_index(platforms = […])` arrived in **2.2.4** (https://github.com/bazel-contrib/rules_oci/compare/v2.2.3...v2.2.4). Also **`apko_image` from https://github.com/chainguard-dev/rules_apko (Apache-2.0)** when it is the final image (the Chainguard/melange pattern), because it also outputs an OCI layout. |
| Output | An OCI image layout directory |
| Root images (what gets published) | Option 1: if the repo has `oci_push` targets, the images they push (`labels(image, kind("^oci_push rule$", //...))`). The workflow **ignores** their `repository` and `remote_tags`, because the workflow owns names and tags. Option 2, otherwise, the query below: every index, plus every image not consumed by an index **or used as another image's `base`**, minus `manual` and `testonly`. A repo with only `oci_load` targets is found the same way, through the image behind them. |
| Query | `let i = kind("^oci_image_index rule$", //...) in let m = kind("^(oci_image\|apko_image) rule$", //...) in ($i + ($m except (labels(images, $i) + labels(base, $m)))) except attr(tags, "\bmanual\b", //...) except attr(testonly, 1, //...)`. The kinds are anchored: an unanchored `kind("oci_image", …)` also matches `oci_image_index`, proven in `bazel-multi-image/`. |
| Inputs to A, not shapes | rules_apko as an `oci_image(base = …)`; https://github.com/bazel-contrib/rules_distroless (Apache-2.0, **beta: its README says it has no stable API**); `pkg_tar` layers. These need nothing from the workflow. |
| Examples | `bazel/` (one index, Bazel 7.7.3) and `bazel-multi-image/` (two indexes, Bazel 9.3.3) |

### B. rules_docker `container_image`: refused, with a migration message (owner decision 3)

https://github.com/bazelbuild/rules_docker (Apache-2.0) is "maintained on an as-needed basis". It was archived in October 2023 and unarchived in November 2024. Its last release is v0.26.0, and it supports WORKSPACE only, so it cannot run on Bazel 9. The workflow detects it (`io_bazel_rules_docker` in WORKSPACE, or a `load("@io_bazel_rules_docker//…")`) and fails with a link to https://github.com/bazel-contrib/rules_oci/blob/main/docs/migrate_from_rules_docker.md.

### C. Other image builders: not in this version

| Builder | Status | Why not now |
|---|---|---|
| **rules_img**, https://github.com/bazel-contrib/rules_img (Apache-2.0, v0.3.28, Tweag) | Maintained | With "build without the bytes" there may be no layer files on disk, and pushing is its own `bazel run` target. That needs its own contract and an example. The workflow detects it and fails with a message. |
| **Nix** `dockerTools` (nixpkgs, MIT) | Maintained | That is `builder: nix` (PR 85). rules_nixpkgs (https://github.com/tweag/rules_nixpkgs, Apache-2.0) supplies Nix toolchains to Bazel and does not build images: a repo using it with rules_oci is shape A. |

### D. Only binaries: the workflow packages them (strategy (i))

Every row is proven end to end in the example repo: two identical builds, `/healthz` `ok` on linux/amd64 and linux/arm64 as 65532, pushed by digest (§15).

| Kind (rule set, licence) | What to build | The output | Default base (`:nonroot`, debian13, pinned) | Image config | Multi-arch |
|---|---|---|---|---|---|
| `go_binary` (https://github.com/bazel-contrib/rules_go, Apache-2.0, 0.65.0) | `<target>` per target platform | One ELF. Static with `pure = "on"`; dynamic glibc when cgo is on. | **Chosen from the ELF, not the kind** (§7.6): no `PT_INTERP` means `static`; a `PT_INTERP` means `cc` | entrypoint `/usr/local/bin/<name>` | Cross-compile with `--platforms` |
| `java_binary` (https://github.com/bazelbuild/rules_java, Apache-2.0, 9.9.0) | **`<target>_deploy.jar`**, an implicit output | One jar with `Main-Class` | `java21`, or the major version given by `java-version`: at least the repo's `--java_runtime_version`, default 21 | keep the base's `["/usr/bin/java","-jar"]`; `cmd` is `/app/<name>_deploy.jar` | **Built once, and one layer appended to each base platform.** JNI dependencies are the exception, and the ELF guard catches them. |
| `py_binary` (https://github.com/bazel-contrib/rules_python, Apache-2.0, 2.5.2) | `<target>` per target platform | The launcher plus `<exe>.runfiles/`, which holds the **hermetic CPython for the target platform** (python-build-standalone) | **`cc`**: glibc only. `python3-debian13` is refused: it brings GPL-3 `libreadline8t64`, Sleepycat `libdb5.3t64` and a second Python that never runs. | entrypoint `["/app/<name>.runfiles/_main/_<name>.venv/bin/python3", "/app/<name>"]`. That is rules_python 2.5.2's script-bootstrap layout for a target in the root package of the main repo. The workflow checks that the path exists in the runfiles and fails if it does not. | Per target platform. **pip wheels are not cross-platform by default** (§10.6). |
| `cc_binary` (https://github.com/bazelbuild/rules_cc, Apache-2.0, 0.2.29) | `<target>` per target platform, excluding `linkshared = True` | One ELF. The proof binary is dynamic: `libc.so.6`, `libpthread.so.0`, `libdl.so.2` | From the ELF: `cc` | entrypoint `/usr/local/bin/<name>` | **A hermetic cross toolchain is required.** The proof uses zig cc from https://github.com/uber/hermetic_cc_toolchain (MIT). |
| `rust_binary` (https://github.com/bazelbuild/rules_rust, Apache-2.0, 0.75.0) | `<target>` per target platform | One ELF, glibc-dynamic by default | From the ELF: `cc`, or `static` for `*-musl` | entrypoint `/usr/local/bin/<name>` | It needs a hermetic Linux C linker. rustc ≥ 1.98 plus zig fails on aarch64, so the proof pins Rust 1.97.1 (https://github.com/uber/hermetic_cc_toolchain/issues/269). |
| `js_binary` (https://github.com/aspect-build/rules_js, Apache-2.0, v3.6.1) | `<target>` per target platform, with **`--@aspect_rules_js//js:use_hermetic_launcher`** | A static launcher stub plus `<exe>.runfiles/`, which holds the target platform's Node.js | `nodejs24` (owner decision 5) | entrypoint is the stub, `env BAZEL_BINDIR=.`, `workdir /app/<name>.runfiles/_main` | Per target platform. The default bash launcher is refused (decision 5): distroless has no bash. |
| `pkg_tar` (https://github.com/bazelbuild/rules_pkg, Apache-2.0, 1.3.0) | Only when named in `bazel-targets` (never discovered) | One tar: a rootfs fragment | `static`, or `base-image` | `entrypoint` is required | Whatever the repo built |

### E. A Dockerfile that `COPY`s Bazel output

The repo keeps a Dockerfile that copies binaries Bazel built, staged by the workflow at `dist/linux_${TARGETARCH}/<basename>`. The example also has a `.dockerignore` of `*` and `!dist/`, which is part of the contract: only staged outputs enter the context. Proven reproducible in `bazel-dockerfile/` (§10.8).

### F. No deployable: libraries and tests

The repo has no image, no binary and no Dockerfile. `auto` does **not** go green silently (§8). `packaging: none` runs `bazel build //...` and `bazel test //...`, sends the JUnit XML to `actions/test/junit-report`, publishes nothing, and says so in the run summary.

### Non-image deployables: detected, reported, not published

`pkg_deb`, `pkg_rpm` and `pkg_zip` (for example an AWS Lambda zip), Helm charts, wasm, static sites. The detect step names them in the summary ("non-image artifact found: //x:y (pkg_deb), not published by this workflow") and they do not change the selected mode.

## 4. Packaging strategy for shape D: (i), decided (owner decision 2)

**(i) Layering outside Bazel** is the chosen strategy, modelled on ko (https://github.com/ko-build/ko, Apache-2.0) and crane (https://github.com/google/go-containerregistry, Apache-2.0, v0.22.1, pinned in `tools.ts`). For each target platform, the workflow:
1. runs `bazel build --platforms=<p>` under the repo's lock;
2. writes one layer with the layer writer (§7);
3. runs `crane append` onto the base pinned by digest;
4. sets the image config (entrypoint, cmd, user, env, workdir, ports);
5. hands the image on as an archive under the build contract (§5).

**(ii) A generated overlay module** was rejected. It is a throwaway root module with `local_path_override` on the repo that adds rules_oci. Proven on `bazel-go-binary-only/`, it:
- ignored the repo's lock, which moved `bazel_skylib` from 1.8.2 to 1.9.0;
- ignored the repo's root-only overrides and `.bazelrc`;
- built a **different binary**: arm64 `b817ac7f…` against `ba396c71…` from the repo's own build.

Alternatives considered:

| Alternative | Verdict |
|---|---|
| `--override_module` | It only replaces a module the graph already has, so it cannot add rules_oci |
| `--inject_repository` (Bazel ≥ 8) with a `BUILD` that uses rules_oci | The injected repository sees only the root module's dependencies, and a binary-only repo has no rules_oci |
| (iii) An aspect from an injected repository (`--aspects=@inject//:layer.bzl%layer`) that writes the layer inside Bazel from the target's exact runfiles | It keeps the repo's root module and lock, and reads the runfiles from Bazel instead of walking a tree. Its tar writer would need a tool binary the injected repo brings along. **Not chosen for this version** (unproven). It is the follow-up if the tree walk of §7 meets a runfiles case it cannot handle. |
| **An adoption PR**: Vionix proposes about 15 lines of rules_oci to the repo, which then becomes shape A under its own lock | **Recommended alongside (i), not instead of it.** It is the owner's "recommendations as PRs" rule. (i) builds the repo today, and the adoption PR moves it to A when the owners agree. Python and Node gain the most, because `py_image_layer` and `js_image_layer` split the interpreter, dependencies and app into cached layers. |

## 5. The build contract: push by digest through `IMAGES` (B1; owner: "sure")

Every mode hands the push job exactly one of two things. **`push.ts` is the only step that writes to the registry**, and it checks every digest it pushes:

| Mode | Hand-off | Push |
|---|---|---|
| A | `LAYOUT` + `DIGEST`: the repo's OCI layout, as today | `crane push <layout>`, then the pushed digest must equal the layout's root digest |
| D, and nix | **`IMAGES`** = JSON `[{archive, platform, digest}]`, one docker-format image archive per target platform (PR 85's contract) | for each entry, `crane push <archive> <repo>@<digest>`, and the pushed digest must equal `digest`. Then `crane index append` writes the index to the first tag, and the remaining tags are added. **No per-arch tag is ever written.** |
| E | `LAYOUT` + `DIGEST`, from `buildx --output type=oci,tar=false` | as A |

How mode D produces each archive, all in the build job:
1. The layer writer writes `layer-<os>_<arch>.tar` (§7).
2. `crane append --platform <p> -b <base>@<digest> -f layer.tar -t local/<name>:<arch> -o raw.tar` writes a docker archive. The tag inside it is a placeholder and is never pushed.
3. A TypeScript step, `actions/oci/config.ts`, rewrites the archive's config blob (entrypoint, cmd, user, env, workdir, exposed ports) and its `manifest.json` entry. It writes `<arch>.tar`.
4. `crane digest --tarball <arch>.tar` gives the `digest` for `IMAGES`.

This was proven on `bazel-go-binary-only/`, with a Python stand-in for step 3:
- The archive digests were amd64 `sha256:fac2fb29…` and arm64 `sha256:676b177e…`, identical on a second run.
- `crane push <archive> <repo>@<digest>` returned exactly those digests.
- `crane index append` produced index `sha256:3591eacc…`, and `/healthz` returned `ok` on both architectures.

These digests differ from the README proofs (index `856a3c78…`) because the archive path writes Docker media types, while `crane mutate` keeps the base's OCI types. A digest is stable *within* one path. The contract fixes the path: the **archive path** is what CI runs.

The rev. 1 text ("every shape ends in an on-disk layout"; "mode D pushes from the build step") is withdrawn.

## 6. Security: split the untrusted build from the push (B2; owner: "ok just as example")

Repository rules, module extensions, `--workspace_status_command` and any other `.bazelrc` option run **the repo's code** with the job's environment. So:

**Minimum, in this version:**
1. **Two tiers of job.**
   - **Build jobs** (`discover`, `build`) run Bazel with `permissions: contents: read` only: no `id-token`, no `packages: write`, no `attestations`. They upload the archives (or the layout) plus `images.json` as an artifact.
   - The **push job** runs **no repo code**. It does not check out the repo, only github-platform's helpers at `job.workflow_sha`. It downloads the artifact, recomputes every digest (`crane digest --tarball`, or the layout's root digest), and fails on any difference from `images.json`. It then pushes, runs the SBOM and licence gates (§10.9), tags and attests.
   - This is the same split `builder: nix` already uses (`nix-image` has `contents: read`).
2. **A scrubbed environment for Bazel.** Every `bazel` invocation gets an allowlisted env: `PATH`, `HOME`, `USER`, `TMPDIR`, `LANG`, `USE_BAZEL_VERSION`, `BAZELISK_*`, and the cache root. That drops `GITHUB_TOKEN`, `ACTIONS_*` (including any `ACTIONS_ID_TOKEN_REQUEST_*`) and every `*_TOKEN` or `*_PASSWORD`.
3. **Read-only registry credentials in the build tier.** The build job's `GITHUB_TOKEN` has `packages: read` only, because permissions are set per job. `crane append` and the Bazel credential helper for private bases (`--credential_helper=<host>=<helper>`) receive that token, and nothing that can write.
4. **`.bazelrc` containment.** No platform secret is ever put in an rc file or on argv, so `--announce_rc` has nothing of ours to print. The workflow appends its own flags *after* the repo's rc and `--config` expansion, and the last value wins:
   - `--noannounce_rc` and `--nostamp`;
   - `--remote_executor=` and `--bes_backend=` (empty: off, owner decision 7);
   - `--remote_cache=`, unless the repo opts in (§10.3);
   - its own `--disk_cache` and `--repository_cache`;
   - `--lockfile_mode=error`, which `bazel-args` can no longer override, because the workflow's flags now come last.

Example layout (illustrative; the job names are the proposal):

```yaml
jobs:
  discover:            # UNTRUSTED: bazel query/cquery runs repo code
    permissions: { contents: read }
    outputs: { legs: ${{ steps.discover.outputs.legs }} }        # JSON [{target, suffix, mode, platforms}]
  build:               # UNTRUSTED, one leg per selected target (§9)
    needs: discover
    permissions: { contents: read, packages: read }             # read-only: base pulls, private bases
    strategy: { matrix: { leg: ${{ fromJSON(needs.discover.outputs.legs) }} } }
    steps:
      - bazel build per target platform (scrubbed env) → layer writer → crane append -o → config.ts → crane digest --tarball
      - upload-artifact: oci-<run_id>-<attempt>-<suffix>  (archives + images.json)
  push:                # TRUSTED: no repo checkout, no repo code
    needs: build
    permissions: { contents: write, packages: write, id-token: write, attestations: write, pull-requests: write }
    strategy: { matrix: { leg: ${{ fromJSON(needs.discover.outputs.legs) }} } }
    steps:
      - download-artifact → re-verify digests → push.ts (IMAGES) → SBOM + app-package gate + licence gate → tags → attest
  images:              # aggregates the legs (§9.2)
    needs: push
```

**Follow-ups, not in this version:** egress allowlisting for the build tier; an attestation of the artifact between jobs; a separate runner pool for untrusted builds; a cache-poisoning review if a repo opts into a remote cache.

One property already holds: GitHub caches written by a pull request are readable only from that pull request, while caches from the default branch are readable everywhere. So a PR cannot poison the cache a main build restores.

## 7. The layer writer: what we learned, as a byte-level spec (B4; owner: "yes take the learnings to be explained")

The layer writer is the one new piece of logic in mode D, and it decides the image digest. It lives in github-platform, never in a customer repo. Its reference is [`proof/oci_layer.py`](proof/oci_layer.py), which uses only the Python standard library and **never runs in CI**. The TypeScript writer, `actions/oci/layer.ts` (with `layer.test.ts`, built after LGTM), must reproduce every vector in [`proof/vectors.json`](proof/vectors.json) **byte for byte**. The vectors are:
- 15 synthetic vectors, 6 of them error cases, which `layer.test.ts` builds from the fixtures in the file;
- 8 recorded Bazel outputs from the examples, which the example repo's CI checks.

A deliberate format change means regenerating the vectors (`python3 -I proof/oci_layer.py --vectors`) in a reviewed PR, which changes image digests. It must never be a silent TypeScript edit. The pinned reference is commit `120d34569fa1759b90c02563e1afcdd23e740cca`, sha256 `0c3e88f2bbea2d93690d7aaf8969523a4dac64e86e6cf0e44c94e37667caf102`.

Each rule below is stated with why it exists and the vector that proves it.

### 7.1 Owner, group and time are zero

**Rule.** Every entry has uid 0, gid 0, empty uname and gname, and mtime 0.
**Why.** Bazel outputs carry the build user's uid and the build time. Copying them makes the digest depend on who built it and when. Owner 0 is safe because the image runs as 65532, which only needs read and execute bits.
**Proof.** Every vector. In the examples, two builds of the same commit gave identical digests for all eight shapes.

### 7.2 Entries are sorted, and every parent directory is emitted

**Rule.** Entries are sorted by name in code-point order, which equals UTF-8 byte order. Every parent directory is written as its own entry, mode 0755, with a trailing `/`.
**Why.** A filesystem walk returns files in an order that varies by filesystem and OS. A missing parent entry makes some runtimes create the directory with the wrong mode.
**Proof.** `file-explicit-mode` (usr, usr/local, usr/local/bin and then the file) and `file-default-modes`.

### 7.3 Modes are normalised, never copied

**Rule.** Directories are 0755 and kept symlinks are 0777. A file is 0755 if any execute bit (`0o111`) is set on the dereferenced file, and 0644 otherwise. An explicit `:MODE` (3 or 4 octal digits after the last `:`) overrides that.
**Why.** Bazel output modes differ between local and sandboxed actions and between hosts. `os.access(X_OK)`, which rev. 1 used, also depends on the user running the writer.
**Proof.** `mode-normalised-from-any-x-bit`: 0o710 becomes 0755, and 0o600 becomes 0644.

### 7.4 Relative in-tree symlinks are kept; absolute and escaping ones are dereferenced

**Rule.**
- A relative symlink whose target, resolved lexically, stays inside the source directory is kept as a link.
- Every other symlink is replaced by the bytes of its target.
- A dangling link, a cycle or a special file (fifo, socket, device) is an error.
- Two specs that write the same path are an error.

**Why.** Bazel builds runfiles out of **absolute** links into the execroot and the source tree. Those paths do not exist in the image, so the bytes must be copied. rules_python's venv is the opposite case: `_main/_server.venv/bin/python3 -> ../../../<interpreter>/bin/python3` must **stay a link**. Python finds its `prefix` through it, and a copied interpreter in the venv does not start. A relative link that escapes the tree points at nothing inside the layer, so it is dereferenced.
**Proof.**
- `tree-relative-symlink-kept`, `tree-absolute-symlink-dereferenced` and `tree-relative-symlink-escaping-dereferenced`.
- The errors: `error-dangling-symlink`, `error-symlink-cycle`, `error-special-file` and `error-duplicate-entry`.
- Recorded `py-runfiles-amd64`, which keeps exactly one link, the venv's. `docker top` on that image shows the hermetic interpreter running.

### 7.5 A pax header only when ustar cannot hold a name

**Rule.** The format is POSIX ustar, as Python tarfile `PAX_FORMAT` writes it. Each header is 512 bytes:
- `name[100]`, NUL-padded;
- mode, uid and gid as 7 octal digits plus NUL;
- size and mtime as 11 octal digits plus NUL;
- the checksum as `%06o\0` followed by a space;
- typeflag `0` (file), `5` (directory) or `2` (symlink);
- `linkname[100]`;
- magic `ustar\0` and version `00`;
- uname, gname, devmajor, devminor and prefix all NUL. The prefix field is never used.

File data follows, NUL-padded to 512 bytes. A pax `x` header comes before an entry **only** when its name or link name is over 100 bytes or not ASCII. It has the name `././@PaxHeader`, numeric fields 0, and records `"<len> path=<v>\n"` and then `"<len> linkpath=<v>\n"`, where `<len>` counts the whole record including itself. The archive ends with two zero blocks and is NUL-padded to a multiple of 10240 bytes.
**Why.** Runfiles paths are long: `rules_python++python+python_3_13_x86_64-unknown-linux-gnu/lib/…` passes 100 bytes within two directories. GNU long names (`././@LongLink`) and the ustar prefix split are other valid encodings of the same tar, with different bytes and so a different digest. One encoding has to be fixed, and this is it.
**Proof.** `long-path-pax-header`; recorded `py-runfiles-amd64` and `node-runfiles-arm64`.

### 7.6 Pack right after each per-platform build, and check the ELF header

**Rule.** The workflow runs `bazel build --platforms=<p>` and then **immediately** runs the writer with `--platform=linux/<arch>`, into `$RUNNER_TEMP/oci-d/<os>_<arch>/layer.tar`, before it builds the next target platform. The writer refuses:
- any regular file that starts with an ELF header for another CPU (`e_machine` 62 for x86_64, 183 for aarch64);
- any Mach-O file.

The same ELF pass records `PT_INTERP`, and that picks the base: none means `static`, `/lib/ld-linux-*` means `cc`.
**Why.** **Bazel reuses one output path for every `--platforms` value.**
- rules_go wrote both architectures to `bazel-out/darwin_arm64-fastbuild-ST-2c5af747e1f8/bin/server_/server`.
- rules_python and rules_js wrote to `bazel-out/darwin_arm64-fastbuild/bin/…`.
- It happens on Bazel 7.7.3 too: the output directory is named after the CPU Bazel runs on, not the target CPU.

So a copy taken after the *next* build, or a runfiles tree whose absolute links point into `bazel-out`, silently packs the other architecture. The ELF check turns that into a failure. It also catches a host-toolchain leak: a macOS cc_binary is Mach-O. And it catches a native wheel built for the wrong architecture.
**Proof.**
- `platform-elf-matches`, `error-platform-elf-wrong-arch` and `error-platform-macho`.
- Live on `bazel-go-binary-only/`: packing the arm64 output with `--platform=linux/amd64` failed with `wrong architecture: /usr/local/bin/server is ELF e_machine 183, linux/amd64 needs 62`.

### 7.7 The runfiles `MANIFEST` is skipped

**Rule.** When the source directory's name ends in `.runfiles`, its top-level `MANIFEST` is not packed. A `MANIFEST` anywhere deeper is ordinary data. `_repo_mapping` is kept.
**Why.** `<exe>.runfiles/MANIFEST` maps each runfile to an **absolute output-base path**: `$HOME`, the user and the checkout path. 1655 of its 1669 lines did so in the Python example. Packing it made the layer depend on the machine: the rev. 1 writer gave `79be33dd…` in one checkout and `4a763790…` in a second checkout of the same commit at another path. A directory-based runfiles tree does not need the manifest, because the launchers find files by directory. `_repo_mapping` holds repository names only.
**Proof.** `runfiles-manifest-skipped`. Recorded `py-runfiles-amd64` gave `3618dcd4…` from both checkouts.

### 7.8 What crane and `config.ts` own, not the writer

- **Owned elsewhere:** gzip compression, `diff_ids`, the config's `history`, `created` and `platform` (crane, from the base), and the image config (`config.ts`, §5).
- **What this means for digests:** the image digests depend on crane's gzip output, so the crane pin (v0.22.1) is part of the reproducibility contract, and a crane bump is reviewed like a vector change.
- **What the push job asserts:** the media types of what it pushed. Docker v2 manifests for the archive path, as for nix; OCI for A and E layouts.

### 7.9 The writer's interface

The CLI is `oci_layer.py [--platform=linux/<arch>] OUT.tar DEST=SRC[:MODE] …`, and the TypeScript API mirrors it: `writeLayer(out, specs, platform?)`. Files are streamed and never read whole into memory (the Python layers are 257–281 MB). A failed run leaves no output file. Hardlinks are written as regular files.

## 8. Mode selection: `packaging: auto`

Shape detection runs **once, before any Bazel command**. Bazel writes a `MODULE.bazel` whenever Bzlmod is on and none exists, on Bazel 7 and 8 too, so checking after a Bazel run gives the wrong answer. After every Bazel invocation the workflow runs `git status --porcelain` in `context`, and fails if Bazel created `MODULE.bazel` or `MODULE.bazel.lock`.

| Step | Check | Result |
|---|---|---|
| 0. Preflight | `.bazelversion` present (§10.1); Bzlmod vs WORKSPACE (§10.2); rules_docker, rules_img or a Nix image builder present | Refuse B/C, or a WORKSPACE repo on Bazel 9, **with a message** |
| 1 | `bazel-targets` set | Its targets, mode from each target's kind |
| 2 | Root images found (§3 A) | **A**, every root image is a leg (§9) |
| 3 | A Dockerfile in `context` that `COPY`/`ADD`s from `<dockerfile-stage-dir>/` | **E**. Parsing rules: line continuations are joined, `COPY --from=<stage>` is ignored, `ARG` defaults are expanded, heredocs are skipped. A Dockerfile that copies from `bazel-bin/` or `bazel-out/` is **refused** with a message: those paths are shared across target platforms (§7.6). A Dockerfile that references no Bazel output belongs to `docker-multiarch-cicd.yaml`, and the step does not choose E. |
| 4 | Binaries found (§3 D discovery) | **D**, every binary is a leg (§9) |
| 5 | Nothing | **Fail** on push, ref and release events, saying that `packaging: none` makes a library repo explicit. On a PR, warn and run build and test. A green run with an empty `image_ref` never happens silently. |

The resolved mode, targets and suffixes are printed in the run summary. The Vionix onboarding PR pins them as explicit inputs, so adding an unrelated target later does not change what ships.

Explicit values are validated against discovery:
- `packaging: image` with no image found fails;
- `binary` with no binary found fails;
- `none` when images exist warns.

**Binary discovery (D).** The kinds are the ones in §3 D, anchored:
```
let b = kind("^(go_binary|java_binary|py_binary|cc_binary|rust_binary|js_binary) rule$", //...) in
  $b except attr(testonly, 1, //...) except attr(tags, "\bmanual\b", //...) except attr(linkshared, 1, //...)
     except deps(//... except $b except tests(//...), 1)
```
The last line drops binaries that another non-test rule uses directly, such as codegen tools, `js_run_binary` tools and `go_cross_binary` inputs. `sh_binary`, `gazelle_binary` and `go_cross_binary` are never matched.

On macros: legacy and symbolic macros are transparent to `query`, which reports the underlying rule (proven by `bazel-multi-image/image.bzl`). So no `bazel-binary-kind` input is needed. An explicit target that is an `alias` is resolved with `cquery --output=label_kind`.

Query flags are a separate set from build flags: no `--disk_cache`, which `query` rejects.

**Message templates:**
- none: `no image or binary target found in <context> (shapes A/D); set packaging: none for a library repo`;
- an unknown kind: `<target> is a <kind>; packaging: binary supports go/java/py/cc/rust/js binaries and pkg_tar`.

## 9. Several targets: compose-like selection (B3; owner decision 4 and "yes")

### 9.1 Selection

Owner decision 4: "just like docker-compose with multiple services, the build will be asked to be generated for 1 service or multiple".

| Input | Behaviour |
|---|---|
| `bazel-targets` set (one target per line, `//pkg:target[=suffix]`) | Exactly those targets, each one leg. This is like `docker buildx bake <svc> <svc>`. |
| `bazel-targets` empty | **Every discovered root image (A), or every discovered binary (D), is one leg.** This is what `docker buildx bake` does with no target. Verified with buildx v0.36.1 on a compose file with two buildable services and one `image:`-only service: the default group was the two buildable services; naming one built only that one; an unknown name failed with `failed to find target nosuch`. |
| Compatibility | If `bazel-image-target` is set, or `//:image` exists and `bazel-targets` is empty, the old single-image behaviour is kept, with a warning that lists any other discovered images. A caller that had `//:image` and another image does not suddenly publish a matrix (§11). |

One difference to note: `docker-multiarch-cicd.yaml` does **not** behave like bake today. Its `ohanalabs-ai/actions/docker/compose/metadata` action picks the single service, and with several services and no `docker-compose-target-service` it fails ("Multiple services found … set input 'target-service'"). This design follows bake, as the owner asked. Aligning `docker-multiarch-cicd.yaml` is a separate question (§17, follow-up).

**Suffix rule** (the image is `ghcr.io/<owner>/<repo>/<suffix>`):
1. The package path with `/` replaced by `-`: `//services/billing:image` becomes `services-billing`.
2. When two legs share a package, every leg of that package appends `-<target name>`: `api-image`, `api-debug`.
3. The root package (`//:image`) gives `""` (no suffix) when it is the only leg, and otherwise the target name.
4. An explicit `=suffix` wins.

Every suffix must match `^[a-z0-9]+([._-][a-z0-9]+)*$`. An invalid or duplicate suffix fails the discover job.

### 9.2 Per-leg jobs and aggregated outputs

| Thing | Rule |
|---|---|
| Jobs | `build` and `push` are matrix jobs over `legs`. Check names become `📦 build (<suffix>)` and `🚀 push (<suffix>)`, so callers must update required status checks once. That is a documented one-time change. |
| Concurrency | Job-level `concurrency.group: oci-<event>-<pr-or-ref>-<context>-<suffix>`, so legs never share or cancel each other. The workflow-level group no longer uses the empty `bazel-image-target`. |
| Cache | Key `oci-bazel-<os>-<arch>-<context>-<hash(.bazelversion, MODULE.bazel.lock or WORKSPACE)>-<suffix>`, with restore-keys falling back to the key without `-<suffix>`. Legs read the shared cache and save their own, with no collision. |
| Outputs | A new **`images`** output: JSON `{"<suffix>": {target, image_ref, image_digest, image_base, build_identity}}`, written by the `images` job from each push leg's `image-<suffix>.json` artifact. The scalar `image_ref`, `image_digest`, `image_base` and `build_identity` keep their meaning **when there is exactly one leg**. With several legs they are empty, and the summary says to use `fromJSON(needs.<job>.outputs.images)`. |
| `slsa-report`, attestations | They run per leg inside `push`, on that leg's digest |
| `github-release` | One release, with a table of every leg's `image_ref` |
| PR comment | One sticky comment with a row per leg, written by `images` (marker `<!-- oci-build-cicd:<context> -->`) |
| `pr-delete` | It lists the org's container packages through the GitHub Packages API, selects names that match `^<repo>(/<suffix>)?/pr/<N>$`, and deletes each. No repo code runs, so a suffix removed by the PR is still cleaned up. |
| Mode F | No `build` or `push` legs, and `images` = `{}`. `slsa-report`, `github-release` and the comment are skipped by `if: needs.images.outputs.count != '0'`, instead of failing on an empty subject. |

## 10. Cross-cutting rules

### 10.1 `.bazelversion`

Today it falls back to 9.3.3 with a warning (§2). Make it **required in two steps**, as its own PR:
1. A release that turns the warning into a run-summary notice for callers.
2. Then a failure.

Add the 8.x checksums to `BAZEL_SHA256`.

### 10.2 WORKSPACE, owner decision 8

WORKSPACE without `MODULE.bazel` is supported **only on Bazel 7 and 8**. Bazel 8 needs `--enable_workspace`, and `--noenable_bzlmod` too unless the repo's rc already sets it. Bazel 9 removed WORKSPACE (https://github.com/bazelbuild/bazel/releases/tag/9.0.0), so it is refused with a migration link (https://bazel.build/external/migration).

A hybrid repo with both files is treated as Bzlmod. The cache key for WORKSPACE repos is `hash(.bazelversion, WORKSPACE, WORKSPACE.bazel)`, the same formula in all three build jobs. Only 7.7.3 is proven (`bazel-workspace-legacy/`); an 8.x WORKSPACE run is in the test plan.

### 10.3 Remote cache and remote execution, owner decision 7

The owner decided: "not at this version, allow it if it independent from the github-platform itself". So:
- There is no remote cache or remote execution managed by github-platform in this version, and no Vault wiring.
- The workflow appends `--remote_executor=` and `--bes_backend=` to every command, always.
- By default it also appends `--remote_cache=`. That is the **safe default: a repo's own remote settings are off on our runners.**

The opt-in is `bazel-repo-remote-cache: read`. It keeps the repo's `--remote_cache`, appends `--noremote_upload_local_results`, and supplies **no credentials**. So it only works with a cache that needs nothing from github-platform, such as a public read-only cache, and the build must succeed without it, because it is only a cache. PR builds never upload.

### 10.4 Target platforms

The OCI string maps to a Bazel label. The order of precedence:
1. a `bazel-platforms` input (`linux/amd64=//:linux_amd64`, one per line);
2. the repo's own `//:linux_amd64` and `//:linux_arm64`, if they exist;
3. `@@rules_go+//go/toolchain:linux_<arch>`, if rules_go is in the graph. Use the canonical `@@` form, because `@rules_go` breaks under `repo_name = "io_bazel_rules_go"`.
4. Bazel ≥ 8: two `platform()` targets injected with `--inject_repository`. That they can see `@platforms` when the root module has no dependency on it is **not verified yet**, and it is in the test plan.
5. Otherwise fail, naming the input.

`linux/arm64/v8` counts as `linux/arm64`. `lib.ts` does that since PR 84, and the indexes do carry `variant: v8`, copied from distroless. The workflow also checks that the base index contains every requested platform before it builds.

### 10.5 One runner, hermetic cross-builds

D builds every target platform on one runner. A kind that needs a C toolchain (cgo, cc, rust) must have a **hermetic cross toolchain in the repo**, and the ELF guard (§7.6) is the enforcement. There is no "runner per arch" in this version. PR 85's native-runner matrix plus a merge-index job is the model if a repo ever needs it.

The base's glibc must be at least the binary's highest `GLIBC_x.y` version reference (debian13 has 2.41). That check is a follow-up.

### 10.6 Python wheels

rules_python's `pip.parse` "by default does not provide cross-platform building support" (https://github.com/bazel-contrib/rules_python/blob/main/docs/pypi/download.md). A repo with native wheels must configure cross-platform resolution itself, for example `requirements_by_platform` with `download_only`. The workflow cannot add that without editing `MODULE.bazel`. What it does is run the ELF guard over every `.so`, so a wrong wheel fails the build instead of shipping.

### 10.7 Stamping, owner decision 9

The owner asked whether stamping relates to build attestations: "if this is related to our build attestations, maybe that should... if not ok". **It does not.**
- SLSA provenance and the GitHub attestation bind the **image digest** to the workflow, the commit and the run. They need nothing inside the image.
- Stamping (`--stamp` with `--workspace_status_command`) embeds volatile data in the binary, so every commit changes the bytes. That breaks the bit-identical digests that let anyone rebuild and check an attestation.

**Decision:**
- Builds are unstamped by default, and the workflow passes `--nostamp` explicitly (§6).
- The commit goes into **index annotations** (`org.opencontainers.image.revision`, `.source`) where the workflow builds the index: D and nix. There the index digest is defined at push time, and §5's check covers the per-arch digests.
- For A and E the repo's layout is pushed byte for byte, so the commit is recorded in the provenance only.
- The attestations are unaffected.
- If stamping is ever needed, it may use only `STABLE_*` keys derived from the commit, never time.

### 10.8 Shape E

- **Builder.** A `docker-container` buildx builder pinned by digest (BuildKit v0.35.1 in the proof), set up with SHA-pinned `docker/setup-buildx-action`.
- **Output.** `--output type=oci,dest=<dir>,tar=false,rewrite-timestamp=true`, so the result is a directory for `push.ts`.
- **Flags and time.** `--provenance=false --sbom=false`, because the workflow attests and makes the SBOM itself, and buildx's attestation manifests would break the platform check. `SOURCE_DATE_EPOCH` is the **head commit's** time, `git log -1 --format=%ct <head-sha>` (on a PR the head SHA, not the merge commit).
- **Dockerfile requirements.**
  - `FROM` must be pinned by digest, or the run fails.
  - The existing docker-review job runs on it.
  - A final stage with `RUN` needs QEMU for the foreign architecture, so E sets up QEMU only when such a `RUN` exists, and says so in the summary.
- **Proof.** Two runs gave index `sha256:a53a5af4…` (§15).
- **Staging.** It covers single files (`dist/linux_<arch>/<basename>`). A runfiles tree in E is not supported; that case is shape D.

### 10.9 SBOM gates, owner decision 1

The owner decided: "allow libraries... that's why we need to enforce at the SBOM like described". The licence gate is now a **required step of the build order (§13, step 4)**, not a follow-up.

- **Where.** In the trusted push job, after PR 84's SBOM step (Syft on the pushed digest) and the app-package gate, and **before tags and attestation**. A failing gate leaves an untagged digest that nothing references.
- **Rule.**
  - Normalise each package's licence to SPDX. Debian `copyright` short names map as `GPL-3+` → `GPL-3.0-or-later` and `GPL-3` → `GPL-3.0-only`.
  - **Refuse** any expression containing a `GPL-3.0*` or `AGPL-3.0*` term that is not joined `WITH` an exception on the allowlist.
  - The initial allowlist is `GCC-exception-3.1` (libgcc-s1, libstdc++6, libgomp1), `Classpath-exception-2.0` and `LLVM-exception`. It changes only by reviewed PR.
  - Report, without failing, other strong copyleft with no linking exception, such as Sleepycat (`libdb5.3t64`) and `GPL-2.0-only` with no exception (§17 follow-up). An unknown or missing licence is reported too.
- **What it would refuse today.** `python3-debian13`'s `libreadline8t64` (GPL-3+). That is one reason D uses `cc` for Python.
- **To verify while building it.** That Syft reports distroless deb licences, which distroless ships as `/usr/share/doc/*/copyright`.
- **Coverage gate.** PR 84's gate already counts application packages only (`MIN_APP_PACKAGES`). For D, the app packages come from the binary: Go build info, jar `pom.properties`, the wheel `METADATA` in the runfiles, `package.json`. Whether rules_go 0.65 writes module build info is to be settled with one Syft run on `bazel-go-binary-only/` (the README and `sbom.ts` disagree). A repo whose binary carries none fails the gate until it adds them. That is the gate working as intended.

### 10.10 Private bases

Bazel `oci.pull` uses the credential helper and crane uses the docker config, both with the build job's read-only token (§6). Private BCR mirrors and `http_archive` hosts are configured with `--registry=` and `--downloader_config` in the workflow's flag set, and never through `bazel-args`.

### 10.11 Timeouts

Python and Node layers are 120–280 MB. Callers building them should set `github-job-timeout-minutes: 45`.

## 11. Rollout and compatibility

| Change | Effect on today's callers | Rollout |
|---|---|---|
| Discovery and matrix | None, while `bazel-image-target` is set or `//:image` exists (§9.1) | Ship. Warn when other images exist. |
| `.bazelversion` required | Today a warning | A notice for one release, then a failure (§10.1) |
| `--nostamp`, `--noannounce_rc`, remote flags off | A repo that relied on `build --stamp` or on its own remote cache changes behaviour | Release note. `bazel-repo-remote-cache: read` restores cache reads. |
| `--lockfile_mode=error` after `bazel-args` | A caller passing `--lockfile_mode` in `bazel-args` is overridden | Release note |
| Matrix check names | Required status checks change for repos with several legs | One-time branch-protection update, listed in the summary |

## 12. The minimum configuration

### 12.1 Inputs, phased (★ = new)

| Phase | Input | Default | Format |
|---|---|---|---|
| 1 | ★ `packaging` | `auto` | `auto` \| `image` \| `binary` \| `dockerfile` \| `none` |
| 1 | ★ `bazel-targets` | `""` (discover, §9) | one `//pkg:target[=suffix]` per line |
| 1 | `bazel-image-target` | unchanged (`//:image`) | kept for compatibility (§9.1) |
| 1 | ★ `bazel-platforms` | discovered (§10.4) | one `linux/<arch>=<label>` per line |
| 1 | ★ `bazel-config` | `""` | comma-separated, each matching `^[A-Za-z0-9_.-]+$`, each becoming `--config=<x>` |
| 2 (D) | ★ `base-image` | per §3 D / ELF | `<ref>@sha256:<64 hex>`. A tag without a digest is refused. |
| 2 (D) | ★ `entrypoint`, ★ `cmd` | inferred | JSON array, e.g. `["/usr/local/bin/server","--flag"]`. For Java, `cmd` replaces the jar path and `entrypoint` replaces `java -jar`. |
| 2 (D) | ★ `image-env` | `""` (`BAZEL_BINDIR=.` is added for js) | one `KEY=value` per line |
| 2 (D) | ★ `workdir` | `""` (the runfiles root for js) | absolute path |
| 2 (D) | ★ `exposed-ports` | `""` | comma-separated, e.g. `8080/tcp` |
| 2 (D) | ★ `java-version` | `21` | major version |
| 3 (E) | ★ `dockerfile`, ★ `dockerfile-stage-dir` | `Dockerfile`, `dist` | paths relative to `context` |
| 3 | ★ `bazel-repo-remote-cache` | `off` | `off` \| `read` (§10.3) |
| — | `context`, `platforms`, `image-name-suffix`, `registry`, `bazel-args`, … | unchanged | `platforms` now also **drives** D and E, with one build per entry. In A it is still a check. |

`--bazelrc` is a startup option, so the workflow's own flags go on the command line (§6), not in an rc file. That changes how `bazelFlags()` builds argv.

### 12.2 Decision table

| Repo shape | Example | `packaging` resolves to | Caller sets |
|---|---|---|---|
| One image at `//:image` | `bazel/` | `image` | nothing |
| Images elsewhere, or several | `bazel-multi-image/` | `image`, one leg each | nothing (`bazel-targets` to choose or rename) |
| `apko_image` as the final image | — | `image` | nothing |
| One binary of any §3 D kind | `bazel-{go,java,py,cc,rust,node}-binary-only/` | `binary` | nothing |
| Several binaries, all services | — | `binary`, one leg each | nothing |
| Several binaries, one service | — | `binary` | `bazel-targets: //cmd/api:api` |
| Bazel output plus a Dockerfile staging `dist/` | `bazel-dockerfile/` | `dockerfile` | nothing |
| Library or tests only | — | `none` | `packaging: none` (otherwise ref builds fail, §8) |
| WORKSPACE, Bazel ≤ 8 | `bazel-workspace-legacy/` | as its shape | nothing |
| rules_docker, rules_img | — | refused with a message | — |
| Needs `--config=ci` | — | any | `bazel-config: ci` |

### 12.3 Caller snippets (after)

```yaml
# Zero inputs: shape A or D, every root image or binary is a leg
jobs:
  image:
    uses: ohanalabs-ai/github-platform/.github/workflows/oci-build-cicd.yaml@main
    with: { builder: bazel, context: services }
    secrets: inherit
```

```yaml
# D with a chosen service out of several binaries
    with:
      builder: bazel
      bazel-targets: |
        //cmd/api:api=api
      exposed-ports: 8080/tcp
```

```yaml
# F: a library repo, explicit
    with: { builder: bazel, packaging: none }
```

## 13. Build order and test plan

Each step is one PR on `oci-build-cicd.yaml` and `actions/oci/`, run against the example repo and with Jira lifecycle. A step is done when its acceptance line holds.

| # | Step | New or changed files | Named tests (`node:test`) | Acceptance |
|---|---|---|---|---|
| 1 | Preflight, discovery, `packaging`, job split (§6, §8) | `detect.ts`, `discover.ts`, `build.ts` (env allowlist, flag order), the yaml (discover/build/push tiers) | `detect: workspace-only / hybrid / bzlmod`; `discover: 0, 1, many images`; `discover: base image excluded`; `discover: manual/testonly excluded`; `discover: alias resolved`; `compat: //:image only keeps single leg`; `env: no *_TOKEN reaches bazel` | `bazel/` builds with no inputs to the same digest as today (`e85adc42…` reproduced); `MODULE.bazel` never created |
| 2 | Matrix, suffixes, `images` output (§9) | `discover.ts`, `vars.ts`, `comment.ts`, `delete.ts`, the yaml | `suffix: package, shared package, root, explicit, invalid, duplicate`; `images: one leg keeps scalar outputs`; `pr-delete: matches suffixed packages` | `bazel-multi-image/` publishes `…/api` = `0f7df7fd…` and `…/worker` = `5c1f8c5e…` |
| 3 | Mode D (i), Go and Java (§4, §5, §7) | `layer.ts` + `layer.test.ts`, `config.ts`, `elf.ts`, `build.ts` | **every vector in `proof/vectors.json`**; `elf: e_machine, PT_INTERP, Mach-O`; `config: entrypoint/cmd/user/env/workdir/ports` | layer digests equal the recorded vectors; `/healthz` ok on both arches for go and java |
| 4 | **Licence gate** (§10.9) | `license.ts` + `license.test.ts` | `GPL-3.0-or-later refused`; `WITH GCC-exception-3.1 allowed`; `Debian GPL-3+ normalised`; `Sleepycat reported`; `unknown reported` | a `python3-debian13`-based test image is refused; `cc-debian13` passes |
| 5 | Mode D, Python and Node | `layer.ts` (runfiles), `build.ts` | the `py-runfiles` and `node-runfiles` vectors; `venv entrypoint missing → error`; `js bash launcher → error` | py `3618dcd4…` / node `30906d94…` layers |
| 6 | Mode D, cc and Rust | `build.ts` (base from ELF) | the `cc`/`rust` vectors | cc `4084d185…` / rust `06eafc06…` layers |
| 7 | Mode E (§10.8) | `build.ts`, the yaml (setup-buildx, QEMU when needed) | `dockerfile: stage-dir detection, bazel-bin refused, FROM digest required` | `bazel-dockerfile/` index `a53a5af4…` with a fixed epoch |
| 8 | Mode F, `.bazelversion` notice, WORKSPACE guard (§10.1, §10.2) | `detect.ts`, `tools.ts` (8.x checksums) | `none: images {} and slsa skipped`; `workspace on 9.x refused`; `workspace on 8.x flags` | `bazel-workspace-legacy/` on 7.7.3 and an 8.x variant |
| 9 | Later, when a real repo needs it | — | — | rules_img; the bake-like default for `docker-multiarch-cicd.yaml` |

## 14. Vionix: what it can detect, and what it does not close

The workflow's own `bazel query` at run time is **authoritative**, and no step above depends on Vionix. Vionix makes onboarding smoother: the onboarding PR pins the resolved inputs.

The static signals the onboarding PR needs are **a requested Level 1 extension**: a scan of BUILD and `.bzl` load/call statements, plus Dockerfile and `.bazelrc` parsing. Level 1 (`bazel-module-deps`) does not do this today. It reads `MODULE.bazel` and WORKSPACE (WORKSPACE detected, not parsed), and BUILD-level target graphs are a v1 non-goal.

| Shape | Signal |
|---|---|
| A | `load("@rules_oci//oci:defs.bzl", …)` plus `oci_image`/`oci_image_index`/`oci_push` calls; `apko_image` |
| B / C | `io_bazel_rules_docker` in WORKSPACE or a load of it; `bazel_dep(name = "rules_img")` |
| D | `*_binary` loads and calls of the §3 D kinds; the `use_hermetic_launcher` flag for js |
| E | A Dockerfile `COPY`/`ADD` from `dist/` |
| Cross-cutting | `.bazelrc` `--config` names, `--remote_cache`/`--bes_backend`, `--stamp`, a committed lock, `.bazelversion` |

This **provides an input to** the PRD's NL5, which asks what targets `cquery` runs on. It does **not close** NL5: that also needs a consumer for the output and a threat analysis. The precedence is the same as §8 (E is checked before D). Follow-up: file the Level 1 extension as a Vionix issue.

`bazel mod graph` lists Bazel modules, not the packages that ship in a layer, so it is not an SBOM source here. That matches the PRD's own reason for deferring it in its §7.

## 15. Examples and proof

Branch `feat/bazel-shapes-examples` of https://github.com/planeodev/bazel-nix-go-service-example, head `d1cf3a1`. The setup:
- macOS arm64, Docker 29.5.2, bazelisk, crane v0.22.1;
- the layer writer fetched at `120d345` with its sha256 checked.

Every shape was built twice and gave identical digests. Every image was pushed by digest and answered `/healthz` with `ok` on linux/amd64 and linux/arm64 as `65532:65532`. Every Bzlmod example's `.bazelrc` sets `--lockfile_mode=error`. The README proof blocks of go, java, py, cc, rust and node were run verbatim and reproduced their digests.

| Directory | Bazel | Layer amd64 / arm64 | Index |
|---|---|---|---|
| `bazel/` (A, PR 83) | 7.7.3 | rules_oci | `e85adc42…` (CI) |
| `bazel-multi-image/` (A ×2) | 9.3.3 | rules_oci | api `0f7df7fd73a71d316900f31a8405d8d1c6664d8424daa073277fc87c49ac1bbe`, worker `5c1f8c5e73f0ed5d8e29320baa38357214efe6e7c5404818f0d0006dbb381c1f` |
| `bazel-go-binary-only/` | 9.3.3 | `1a52c1e4…` / `b32ea6d3…` | `856a3c783d230186fe0eca4c15fd631bad346f5ca1ea1107cdc74c776cda9a09` (strategy (ii) for comparison: `4018f471…`, a different binary) |
| `bazel-java-binary-only/` | 9.3.3 | `47488372…` (one layer for both) | `aa229a27f7bcbee222b06a115c2433dd811388d4080cf0cc2e195060c3d246f4` |
| `bazel-py-binary-only/` | 9.3.3 | `3618dcd4…` / `4a39f9dc…` (identical from a second checkout path) | `624741a64e410f1d89642129c060bec0f64916dfcbcdf7918c1267be6e2c1015` |
| `bazel-cc-binary-only/` | 9.3.3 | `64d7fee1…` / `4084d185…` | `beb032fb9ca4d7a0cd491420cdb68638d391986cd7be777771c170e8b592f9ad` |
| `bazel-rust-binary-only/` | 9.3.3 | `06eafc06…` / `4b875620…` | `a9397975cda95f5d46453cae182844af60ff944ffcad5181a410ef059bc690c5` |
| `bazel-node-binary-only/` | 9.3.3 | `14d1bc44…` / `30906d94…` | `e1ec565c3762351d41f94a85fd9b978fb8ae1295a6363c56f5a031011367b010` |
| `bazel-dockerfile/` (E) | 9.3.3 | buildx | `a53a5af489d15777aeac3661e296ab31931c8fb1e293fdb73df3e8d499d4f074` |
| `bazel-workspace-legacy/` | 7.7.3 | `f40ba44c…` / `e1636f30…` | `274d88a67aa12c147e1b9a0cca4063b5b459cd4b97406cff9f8771137ab9766e`; Bazel 9.3.3 refuses, as expected |

The §5 archive-contract prototype gave per-arch `fac2fb29…` and `676b177e…`, and index `3591eacc…`.

## 16. Licences

| Component | Licence |
|---|---|
| Bazel, bazelisk, rules_oci, rules_go, rules_java, rules_python, rules_cc, rules_rust, rules_js, rules_nodejs, rules_pkg, rules_img, rules_distroless, rules_apko, rules_nixpkgs, ko, crane, distroless build files, BuildKit | Apache-2.0 |
| hermetic_cc_toolchain (zig cc); zig; nixpkgs | MIT |
| python-build-standalone | The *tooling* is MPL-2.0. The interpreter it ships is PSF-2.0 plus its bundled libraries' licences. It uses **libedit, not GNU readline**, and disables `_gdbm` (`docs/running.rst`, "Licensing"). |
| Node.js (in the Node runfiles) | MIT, plus its bundled dependencies |

The base-image packages, read from each image's `/var/lib/dpkg/status.d`:

| Base (debian13) | Packages relevant to the licence gate |
|---|---|
| `static` | none: ca-certificates, media-types, tzdata, tzdata-legacy, netbase, base-files |
| `cc` | `libgcc-s1`, `libstdc++6`, `libgomp1`: GPL-3 **with GCC-exception-3.1** (allowed). `libc6`: LGPL. |
| `java21` | the same GCC-exception libraries; the Temurin JRE: GPL-2.0 **with Classpath-exception-2.0** (allowed) |
| `python3` (not used) | **`libreadline8t64`: GPL-3+, no exception (refused)**; **`libdb5.3t64`: Sleepycat (reported)**; plus the cc set |
| `nodejs24` | the cc set |

## 17. Decisions (owner, in session, 2026-12-02)

| # | Question | Owner's answer | Applied in |
|---|---|---|---|
| 1 | Does "never GPL-3" cover base-image packages? | "allow libraries... that's why we need to enforce at the SBOM like described" | §10.9: exception-licensed libraries allowed, plain GPL-3 refused, licence gate is build-order step 4 |
| 2 | Default packaging for D? | "yes" (crane layering) | §4 |
| 3 | rules_docker? | "yes refuse with migration" | §3 B |
| 4 | Several binaries or images? | "just like docker-compose with multiple services, the build will be asked to be generated for 1 service or multiple" | §9: `bazel-targets`, bake's build-all default, per-leg suffix and outputs |
| 5 | Node launcher? | "yes" (JavaScript launcher on distroless/nodejs24, or the repo's `js_image_layer`) | §3 D; `bazel-node-binary-only/` |
| 6 | C/C++, Rust and Node examples now? | "now as we are documenting vionix github-platform capability and we will be ready for customers in the future so add it now" | §15: `bazel-{cc,rust,node}-binary-only/` |
| 7 | Remote cache / RBE? | "not at this version, allow it if it independent from the github-platform itself" | §10.3: off by default, `read` opt-in, no credentials, no Vault |
| 8 | WORKSPACE on Bazel ≥ 9? | "yes" (no support) | §10.2 |
| 9 | Stamping? | "if this is related to our build attestations, maybe that should... if not ok" | §10.7: unrelated; unstamped by default, commit in index annotations |
| 10 | Base digests? | "sure" (one table, upstream-release-watch PRs) | The table lives in `actions/oci/lib.ts`, bumped by the upstream-release-watch capability |
| B1 | One build contract, PR 85's `IMAGES` | "sure" | §5 |
| B2 | Split the untrusted build from push/attest | "ok just as example" | §6: the minimum plus an example layout; hardening is a follow-up |
| B3 | Per-target outputs and aggregation | "yes" | §9.2 |
| B4 | A byte-level spec for the layer writer | "yes take the learnings to be explained" | §7 |

**Open follow-ups** (no decision needed now):
- whether `docker-multiarch-cicd.yaml` adopts bake's build-all default;
- the policy on non-GPL strong copyleft (Sleepycat, GPL-2.0-only);
- the glibc-version check;
- the aspect alternative (iii);
- rules_img;
- the B2 hardening list.

## 18. Review response (egm-review of rev. 1 at `b7e7d90`)

| Finding | Status | Where, and how |
|---|---|---|
| B1 contract contradiction, shared per-arch tags | **Fixed** | §5: PR 85 `IMAGES` for D, layout for A/E; `push.ts` alone writes; no per-arch tags. The proofs now push by digest. |
| B2 untrusted code beside credentials | **Fixed (minimum)** | §6: job tiers, scrubbed env, read-only token, flag order. Remote cache and Vault are gone (decision 7). Hardening is listed as a follow-up (owner: "just as example"). |
| B3 matrix breaks outputs and state | **Fixed** | §9: `images` output, scalar outputs for one leg, per-leg concurrency and cache, suffix rule and validation, pr-delete by package listing, mode F job graph |
| B4 layer writer underspecified | **Fixed** | §7: byte format, modes, symlinks, errors, streaming, the ELF guard, `MANIFEST` skip, crane-owned fields. The vectors grew to 15 synthetic and 8 recorded. Rechecked against `8d8b8e6`: its §4.4 had the vectors but not the MANIFEST, ELF or mode rules. |
| M1 taxonomy gaps | **Fixed** | §3 A: apko, `oci_push` roots, `oci_load`, in-repo bases, manual/testonly. Non-image deployables get their own row. |
| M2 binary over-matching, macros, cgo | **Fixed** | §8: anchored kinds and exclusions; macros are transparent (`bazel-binary-kind` dropped); alias via cquery; base from the ELF; `tar` explicit-only; separate query flags; message templates |
| M3 `auto` and F green | **Fixed** | §8: step 0, B/C refusal, F fails on ref/release unless `packaging: none`, Dockerfile rules, `bazel-bin/` refused, summary and validation |
| M4 compatibility and "today" | **Fixed** | §2 corrected; §9.1 keeps `//:image`; §10.1 and §11 roll out `.bazelversion` in two steps, with 8.x checksums |
| M5 arm64/v8, label mapping | **Fixed** | §10.4. arm64/v8 was already normalised by PR 84; `@@rules_go+`; `bazel-platforms`; injected platforms in the test plan |
| M6 pip cross-arch claim | **Fixed** | §10.6 and the py README: the precondition is stated, plus the ELF guard over `.so` |
| M7 shape E fit | **Fixed** | §10.8: builder, `tar=false`, attestation flags, commit epoch, digest-pinned FROM, QEMU, docker-review. Re-proven with all of them. |
| M8 SBOM false green | **Fixed** (in PR 84) / **Clarified** | PR 84 merged the app-package count. §10.9 names the app-package sources and drops `bazel mod graph`. The rules_go fact is still to be settled. |
| M9 stamping and annotations | **Fixed** | §10.7: `--nostamp`; annotations only where the index is built at push time |
| M10 WORKSPACE guard | **Fixed** | §8 and §10.2: detect before Bazel, `git status` check, Bazel 8 flags, hybrid repos, cache-key formula |
| M11 runner per arch | **Fixed** | §10.5: not in this version; hermetic cross toolchain plus the ELF guard |
| M12 Vionix overstated | **Fixed** | §14 reworded as a requested Level 1 extension; NL5 not closed |
| M13 licences incomplete | **Fixed** | §16: Sleepycat, libgomp1, tzdata-legacy, the JRE row, the PBS row corrected |
| M14 no test plan | **Fixed** | §13: files, named tests, acceptance per step |
| M15 input formats, Vault | **Fixed** | §12.1 formats; `image-env`, `workdir`, `bazel-config` validation; Vault removed (decision 7); the `--bazelrc` startup note |
| M16 scope, alternatives | **Fixed / Partly rejected** | §4: alternatives incl. the aspect (iii) and adoption PRs; inputs phased. **Rejected:** dropping D from phase 1, because the owner decided to cover D now (decision 6). |
| M17 structure | **Fixed** | §0, §1 goals and non-goals, §6 security, §11 rollout, §13 tests, §17 decisions; §3 C trimmed; "cross-cutting" no longer lettered |
| M18 terms | **Fixed** | §0 glossary; "github-platform" vs "target platform"; caller snippets in §12.3 |
| Nits | **Fixed** | rules_oci 2.2.4; rules_img 0.3.28; output-path reuse explained as general Bazel behaviour (§7.6); Java built once and its version rule; the Python venv path caveat; timeouts (§10.11); the lock override; full URLs; "comma-separated"; rules_pkg 1.3.0; "about 80 lines" and subjective words removed. Examples: dockerfile digests un-swapped, py MODULE comment, registry/bash prerequisites in every proof block, the WORKSPACE README claims corrected, `.dockerignore` in §3 E. |

## 19. Revision log

| Rev. | Date | Change |
|---|---|---|
| 1 | 2026-12-02 | First design (taxonomy A–G, strategies (i)/(ii), minimum config, six examples), with the layer writer moved to `proof/` and golden vectors |
| 2 | 2026-12-02 | The owner's ten decisions and four blocker answers folded in; the egm-review answered (§18). Build contract = PR 85 `IMAGES`; job split; compose-like selection and aggregated outputs; the layer-writer spec with its learnings (MANIFEST skip, ELF guard, mode normalisation, errors); licence gate as a build step; cc, Rust and Node examples; every proof pushed by digest under `--lockfile_mode=error`. |
