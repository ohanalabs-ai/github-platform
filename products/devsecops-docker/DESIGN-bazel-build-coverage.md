# Design: build any Bazel repo into an image (devsecops-docker, `oci-build-cicd.yaml`)

| | |
|---|---|
| Status | **Proposed, rev. 3.1** (ready for review). The owner gave LGTM on rev. 1 (https://github.com/ohanalabs-ai/github-platform/pull/86#issuecomment-7340658150). The owner's decisions are in §17. Rev. 3 answers the round-2 egm-review (§18) and the owner's licence-check answers of 2026-12-02. `oci-build-cicd.yaml` and `actions/oci/` do not change in this PR. |
| Issue | https://github.com/ohanalabs-ai/github-platform/issues/82 |
| Builds on | https://github.com/ohanalabs-ai/github-platform/pull/83 (`builder: bazel`), https://github.com/ohanalabs-ai/github-platform/pull/84 (SBOM app-package gate, arm64/v8), https://github.com/ohanalabs-ai/github-platform/pull/85 (`builder: nix`, the `IMAGES` push-by-digest contract). All three are merged; main is at `bdaaa7b`. |
| Proof | https://github.com/ohanalabs-ai/bazel-nix-go-service-example/pull/5 (branch `feat/bazel-shapes-examples`) |
| References and vectors | [`proof/oci_layer.py`](proof/oci_layer.py) and [`proof/oci_config.py`](proof/oci_config.py), with [`proof/vectors.json`](proof/vectors.json) (§7); [`proof/licenses/`](proof/licenses/), with the licence-check reference, fixtures and expected results (§10.9) |
| Policy record | https://github.com/planeodev/planeo-infra/pull/752: the "never GPL-3" addendum for container images |
| Vionix | https://github.com/ohanalabs-ai/vionix-codegraph-analyzer/pull/149 (Bazel analyzer PRD), §14 |

## 0. Terms

| Term | Meaning here |
|---|---|
| **github-platform**, **the workflow** | `ohanalabs-ai/github-platform` and its reusable `oci-build-cicd.yaml` |
| **target platform** | A Bazel `platform()`, for example `//:linux_arm64`, that a build is *for*. The OCI string `linux/arm64` maps to it (§10.4). |
| **shape** | What a repo has. A: an image rule. B: rules_docker. C: rules_img or a Nix image. D: only binaries. E: a Dockerfile over Bazel output. F: no deployable. B and C are refused. |
| **`packaging`** | The input that picks how the workflow builds an image: `image` (A), `binary` (D), `dockerfile` (E), `none` (F), or `auto`. "**mode**" means the resolved value. |
| **leg** | One selected target: one image name, one matrix entry (§9). |
| **strategy (i), (ii), (iii)** | Ways to package a binary: (i) layering outside Bazel, which is chosen; (ii) a generated overlay module, rejected; (iii) an aspect, deferred (§4). |
| **kind** | A target's rule kind, as `bazel query` reports it |
| **runfiles** | The `<exe>.runfiles/` tree next to an executable |
| **execroot** | The directory where Bazel runs actions. `cquery --output=files` paths are relative to it. |
| **root module** | The Bzlmod module `bazel` runs in. Only its lock and overrides count. |
| **BCR**, **RBE** | Bazel Central Registry; remote build execution |
| **untrusted job**, **trusted job** | A job that runs the repo's Bazel code; a job that runs none of it and holds the write permissions (§6) |
| **`build_identity`** | The base64 OIDC claims of a ref or release build, for `docker-image-attest.yaml` |
| **base family** | `static` or `cc`: which distroless base the layer's ELF files need (§7.6) |

## 1. The question, the answer, goals

The owner asked whether the workflow can build any Bazel repo, and what it must supply when a repo builds no image.

**Answer.** Only shape A hands over an image. For shape D the workflow supplies:
- a distroless base pinned by digest (§10.12);
- an entrypoint;
- user 65532;
- one reproducible layer written from the Bazel output: one file for Go, C/C++ and Rust, a jar for Java, an executable plus its runfiles for Python and Node.

All six languages are proven end to end (§15).

**Goals**
- One workflow covers A, D, E and F.
- Most repos set zero inputs (§12).
- Several targets work like docker-compose services (§9).
- Digests are reproducible across runs, checkouts and hosts: the Go layer on a Linux host equals the one built on macOS (§15).
- An image holds the bytes the repo's own `bazel build` produced.

**Non-goals (this version)**
- rules_docker, rules_img and Nix images.
- Platform-managed remote cache or remote execution (decision 7).
- WORKSPACE on Bazel ≥ 9 (decision 8).
- A runner per architecture.
- Library-repo CI beyond build and test.

## 2. What exists today (main at `bdaaa7b`)

| Fact | Where |
|---|---|
| `builder: bazel` runs **one** `bazel build` of `bazel-image-target` (default `//:image`) without `--platforms`, finds the layout with `cquery --output=files`, and pushes it. | `actions/oci/build.ts`, `push.ts` |
| `push.ts` **tags while it pushes**: the layout goes to `tags[0]`, `crane index append … -t tags[0]` for nix, then `crane tag` for the rest. The index digest is read back by tag. | `push.ts:47-60` |
| **Provenance is attested before the SBOM step**: attest provenance, then Generate SBOM, then the SBOM coverage gate, then attest SBOM. | `oci-build-cicd.yaml:401-430` |
| Three event jobs: `pr-build`, `ref-build` and `release-build`. Each has its own tag mode, its `build_identity` and, for release only, the Docker Hub mirror. `github-release` and `slsa-report` `needs:` them by name. `nix-image` builds archives per platform in a `contents: read` job, but `pr-build` checks out the caller with the workflow-wide write permissions. | `oci-build-cicd.yaml:228-1072` |
| `tools.ts` pins Bazel **7.7.3 and 9.3.3 exactly** (no 8.x). With no `.bazelversion` it falls back to 9.3.3 with a warning. | `tools.ts:42-71` |
| `--lockfile_mode=error` only when a lock exists; a lockless repo gets a warning. `bazel-args` lines come after it. No `--nostamp`. | `build.ts:29-39, 70-71` |
| The SBOM gate counts **application** packages (`APP_PURL_TYPES`), with `sbom-min-app-packages` default 1. `linux/arm64/v8` counts as `linux/arm64`. | `sbom.ts`, `lib.ts` |

## 3. Taxonomy

Licences and maintenance status were checked on 2026-12-02 (§16).

### A. An image rule in the repo

| | |
|---|---|
| Rules | `oci_image` and `oci_image_index` (https://github.com/bazel-contrib/rules_oci, Apache-2.0, v2.3.5; `oci_image_index(platforms=…)` since 2.2.4). Also `apko_image` (https://github.com/chainguard-dev/rules_apko, Apache-2.0) when it is the final image. |
| Root images | If `oci_push` targets exist, the images they push, and the workflow ignores their `repository` and `remote_tags`. Otherwise every index, plus every image that no index consumes and that is not another image's `base`, minus `manual` and `testonly`. An `oci_load`-only repo is found through its image. |
| Query | `let i = kind("^oci_image_index rule$", //...) in let m = kind("^(oci_image\|apko_image) rule$", //...) in ($i + ($m except (labels(images, $i) + labels(base, $m)))) except attr(tags, "\bmanual\b", //...) except attr(testonly, 1, //...)`. The kinds must be anchored: a bare `kind("oci_image", …)` also matches `oci_image_index` (proven in `bazel-multi-image/`). The `apko_image` and `oci_push` paths have no example yet (§13 step 1 tests). |
| Inputs to A | rules_apko as a base; rules_distroless (https://github.com/bazel-contrib/rules_distroless, beta); `pkg_tar` layers |

### B. rules_docker: refused with a migration message (decision 3)

rules_docker (https://github.com/bazelbuild/rules_docker) is maintained only as needed and supports WORKSPACE only. Preflight detects `io_bazel_rules_docker` and fails, linking https://github.com/bazel-contrib/rules_oci/blob/main/docs/migrate_from_rules_docker.md.

### C. rules_img and Nix: not in this version

**rules_img** (https://github.com/bazel-contrib/rules_img, v0.3.28) may keep no layer files on disk and pushes through its own `bazel run` target. Preflight detects it and fails with a message.

**Nix** is `builder: nix`. rules_nixpkgs provides Nix toolchains, and a repo that uses it with rules_oci is shape A.

### D. Only binaries: the workflow packages them

Every row is proven (§15). The base family comes from the ELF files (§7.6), never from the kind.

| Kind (licence, version) | Build | Output (from `cquery --output=files`) | Base | Image config (§5, `config.ts`) | Notes |
|---|---|---|---|---|---|
| `go_binary` (rules_go, Apache-2.0, 0.65.0) | `<t>` per target platform | the single file | family from the ELF: `static` (pure) or `cc` (cgo) | `Entrypoint ["/usr/local/bin/<name>"]` | rules_go 0.65 embeds build info: Syft finds `pkg:golang/<main>` and `pkg:golang/stdlib@1.26.11` (§10.9) |
| `java_binary` (rules_java, Apache-2.0, 9.9.0) | `<t>_deploy.jar`, once | the single jar | `java21`; a higher major when the repo's rc sets `--java_runtime_version` above 21 | `Cmd ["/app/<name>_deploy.jar"]` (the base's entrypoint stays `java -jar`) | Architecture-independent: one layer on each base platform. The ELF guard does **not** look inside jars, so JNI native libraries are not checked (§10.5). |
| `py_binary` (rules_python, Apache-2.0, 2.5.2) | `<t>` per target platform | the non-`.py` file (the launcher) plus `<launcher>.runfiles/` | family over every ELF in the runfiles: `cc` (python-build-standalone needs glibc) | `Entrypoint ["/app/<name>.runfiles/_main/_<name>.venv/bin/python3", "/app/<name>"]`. That path is rules_python 2.5.2's script-bootstrap layout for a root-package target; the workflow checks it exists. | `python3-debian13` is not used (§10.9). Native wheels need the repo's own cross-platform `pip.parse` setup (§10.6). |
| `cc_binary` (rules_cc, Apache-2.0, 0.2.29) | `<t>` per target platform, excluding `linkshared = True` | the single file | from the ELF: `cc` (the proof binary needs `libc.so.6`, `libpthread.so.0` and `libdl.so.2`, plus the interpreter) | `Entrypoint ["/usr/local/bin/<name>"]` | A hermetic cross toolchain is required: zig cc from hermetic_cc_toolchain (MIT) in the proof (§10.5) |
| `rust_binary` (rules_rust, Apache-2.0, 0.75.0) | `<t>` per target platform | the single file | from the ELF: `cc` for glibc, `static` for `*-musl` | `Entrypoint ["/usr/local/bin/<name>"]` | **rustc 1.98-1.100 with zig cc fails to link aarch64-linux** (`--fix-cortex-a53-843419`, https://github.com/uber/hermetic_cc_toolchain/issues/269, open; the fix is in rustc 1.101 per that issue). The proof pins Rust 1.97.1, three minors behind stable 1.100.1. Register only the Linux zig toolchains (§15). |
| `js_binary` (aspect_rules_js, Apache-2.0, **3.6.1, pinned**) | `<t>` per target platform | the stub (non-`.cjs`) plus `<stub>.runfiles/` | family over every ELF: the stub is static, but the Linux `node` it runs is glibc-dynamic, so `cc`; the base is `nodejs24` (decision 5) | `Entrypoint ["/app/<name>"]`, `Env ["BAZEL_BINDIR=."]`, `WorkingDir "/app/<name>.runfiles/_main"` | Decision 5's "JavaScript launcher" is rules_js's **hermetic launcher, an experimental flag that is off by default** (`--@aspect_rules_js//js:use_hermetic_launcher`). **The repo sets it** in its `.bazelrc`, and the workflow refuses a bash launcher. The base's own node is never used. Strategy (i) leaves `JS_BINARY__BINDIR` and `TARGET_CPU` at their analysis-time values, where `js_image_layer` overrides them; the proof runs without them. |
| `pkg_tar` (rules_pkg, Apache-2.0, 1.3.0) | only when listed in `bazel-targets` | the single tar, packed as-is | `static`, or `base-image` | `entrypoint` input required | — |

### E. A Dockerfile over Bazel output: explicit only

`packaging: dockerfile` is chosen only explicitly, never by `auto` (§8). It needs `bazel-targets` to list the binaries to stage at `dist/linux_<arch>/<basename>`, a `.dockerignore` of `*` / `!dist/`, and the rules in §10.8.

### F. No deployable

`packaging: none` builds and tests (§9.3, job `bazel-test`) and publishes nothing. `auto` with nothing found fails on push and release events (§8).

### Non-image deployables

`pkg_deb`, `pkg_rpm`, `pkg_zip`, Helm charts, wasm and static sites are named in the summary and not published.

## 4. Packaging strategy for D: (i) (decision 2)

For each target platform:
1. `bazel build --platforms=<p>` under the repo's lock;
2. the layer writer (§7) writes one layer, with the ELF guard;
3. `crane append` onto the pinned base, writing an **archive** (`-o`);
4. `config.ts` sets the image config in that archive (§5);
5. `crane digest --tarball` gives the image digest, and the archive enters the `IMAGES` contract.

**(ii)**, a generated overlay module, is rejected. It ignored the repo's lock (`bazel_skylib` went from 1.8.2 to 1.9.0) and built a different binary (`b817ac7f…` against `ba396c71…`).

| Alternative | Verdict |
|---|---|
| `--override_module`, `--inject_repository` with rules_oci | They cannot add rules_oci to a repo that has none |
| (iii) an aspect from an injected repository | Deferred. It is unproven and would need a tool binary. It becomes the follow-up if the tree walk meets a runfiles case it cannot handle. |
| An adoption PR (Vionix proposes rules_oci to the repo, which then becomes shape A under its own lock) | Recommended alongside (i), as the owner's "recommendations as PRs" rule. **Owner of the step:** Vionix, filed as a follow-up issue (§17). It is not in the github-platform build order. |

## 5. The build contract and the trusted push sequence (round-2 RB1)

### 5.1 What the untrusted build hands over

| Mode | Artifact | Manifest file |
|---|---|---|
| A, E | the OCI layout directory | `build.json` = `{mode, layout: "<relative path>", digest, platforms}` |
| D, nix | one docker-format archive per platform | `build.json` = `{mode, images: [{archive: "<relative path>", platform, digest}]}`. This is the PR 85 `IMAGES` contract, with paths **relative to the artifact root**. |

### 5.2 The trusted push sequence: `push.ts` changes

`push.ts` is split into two exported steps. **The rev. 2 claim that push is unchanged is withdrawn.**

1. **`publish` (untagged, by digest).**
   - A and E: `crane push <layout> <repo>@<digest>`.
   - D and nix: for each image, `crane push <archive> <repo>@<digest>`, checking that the returned digest equals the expected one.
   - Then **the index**: `registry.ts` builds the OCI image-index JSON itself. Each child is `{mediaType, size, digest, platform}`, taken from `crane manifest <repo>@<digest>` and in the order of the `platforms` input. It adds the annotations `org.opencontainers.image.revision` (the head commit) and `org.opencontainers.image.source` (the repo URL), computes the sha256, and PUTs it to `/v2/<name>/manifests/<sha256>` (`Content-Type: application/vnd.oci.image.index.v1+json`). It uses the Docker Registry v2 token flow with `REGISTRY_TOKEN`: `GET /v2/`, then a 401 Bearer challenge, then the token request with `scope=repository:<name>:push,pull`.
   - The index digest is known **before** the PUT and is compared with the registry's `Docker-Content-Digest`. This replaces `crane index append -t` and its read-back by tag: `crane index append` cannot set annotations, and `crane mutate --annotation` refuses an index.
2. **Gates on the digest, still untagged.** For each platform: Syft SBOM → PR 84's app-package gate → licence check in report mode (the PR check itself is a separate job, §10.9).
3. **Attest**: provenance and SBOM on the digest. **This moves provenance after the SBOM step**, a change to main's order.
4. **`tag`**: `crane tag <repo>@<digest> <tag>` for each tag. A failed gate leaves an untagged digest. The `pr-delete` job and the registry's untagged-version cleanup remove it (§9.2).

Changes for existing callers (§11):
- **nix index digests change**, because of the annotations and the TS-built index;
- **A and E layouts are pushed unchanged**, so their digests stay equal to the layout root, and their commit is recorded only in the provenance.

### 5.3 How the trusted job validates what the untrusted jobs produced (round-2 RM1)

The push job re-checks everything that came from repo code before it uses it:
- the `legs` JSON against its schema: target-label regex, suffix regex, uniqueness, the mode enum, and platforms ⊆ the `platforms` input;
- `build.json`: every path relative, with no `..` and not absolute; every digest matching `^sha256:[0-9a-f]{64}$`; platforms unique and matching the leg's;
- each archive: the `crane digest --tarball` result equals the claim; the config's `os`, `architecture` and `variant` equal the platform (PR 85's `archivePlatform()`); **in mode D only**, `config.User` is `65532:65532` and **the archive's first layers' `diff_ids` equal the pinned base's for that platform** (§10.12), so the untrusted build cannot have swapped the base. nix archives carry their own user and have no distroless base, so they get only the digest and platform checks, as PR 85's `nix.ts` does today;
- a layout: its root digest and its platforms (`platformDiff`).

The push job restores **no** build cache and installs **crane only** (a new `tools.ts` mode, `crane-only`).

## 6. Security: tiers (decision B2, owner: "ok just as example")

**Minimum, in this version:**
1. **Tiers.**
   - Untrusted jobs (`discover`, `bazel-build`, `bazel-test`, and `nix-image` as it is today) have `permissions: { contents: read, packages: read }`. Job permissions are the boundary.
   - Trusted jobs (`pr-build`, `ref-build` and `release-build`, as push tiers, plus `images` and `licenses`) never check out the repo and never run its code.
2. **Scrubbed environment.** Every Bazel invocation gets an allowlisted env: `PATH`, `HOME`, `USER`, `TMPDIR`, `LANG`, `USE_BAZEL_VERSION`, `BAZELISK_*` and the cache root. `bazel shutdown` runs after each Bazel step, because the server outlives `bazel build`. The scrub is defence in depth; the permissions are the boundary.
3. **Read-only registry access** in the untrusted tier, through the job's `packages: read` token.
   - For private bases, Bazel uses `--credential_helper=<host>=$RUNNER_TEMP/oci-cred/helper`. The helper is a small Node script that the workflow writes. It answers Bazel's credential-helper protocol (a JSON request on stdin, `{"headers": {"Authorization": ["Bearer …"]}}` on stdout) from a 0600 token file. Bazel itself never sees the token in its env.
   - crane reads the same token through a docker config written only for that step.
4. **Flag order.** The workflow's flags go **after** the repo's rc and `--config` expansion: `--noannounce_rc`, `--nostamp`, its `--disk_cache` and `--repository_cache`, the lockfile mode (§10.13) and, for D kinds with runfiles, `--build_runfile_links --remote_download_outputs=all` (§7.6).
   - The flags apply to `build`, `cquery` and `info`. `query` gets only `--noannounce_rc` plus the lockfile mode, because it rejects build options.
   - The repo's own remote settings are left alone (§10.3), and on `pull_request` events `--noremote_upload_local_results` is added.

**Follow-ups (not this version):** egress allowlisting; an artifact attestation between tiers; a separate runner pool for untrusted builds.

GitHub's cache isolation already keeps a PR's caches out of the default branch.

## 7. The layer writer: what we learned, as a byte-level spec (decision B4, owner: "yes take the learnings to be explained")

**The vectors are the contract.**
- The TypeScript writer is `actions/oci/layer.ts`, extending main's `tar.ts` writer.
- The ELF code is `elf.ts`; the config writer is `config.ts`.
- Their tests are `layer.test.ts`, `elf.test.ts` and `config.test.ts`.
- They must reproduce every entry of [`proof/vectors.json`](proof/vectors.json) byte for byte:
  - 26 synthetic layer vectors, 13 of them errors, each matched by its `error_prefix`;
  - 6 `interp` vectors;
  - 4 `config` vectors.
- The prose below is the explanation. The references are `proof/oci_layer.py` (commit `d951c1391bec6abf0cf685096e44574468443f86`, sha256 `0380d037…`) and `proof/oci_config.py` (sha256 `0ade184e…`). They were generated with Python 3.14.7.
- To regenerate, run `python3 -I proof/oci_layer.py --write-vectors proof/vectors.json`, which replaces only the `synthetic` and `interp` sections, and `python3 -I proof/oci_config.py --write-vectors proof/vectors.json`, which replaces only `config`.
- The 8 `recorded` vectors are real Bazel outputs. They are checked in the example repo's CI, wired with §13 step 3; until then, in the README proofs.

API:
- `writeLayer(out: string, specs: LayerSpec[], platform?: "linux/amd64"|"linux/arm64"): Promise<void>`. A `LayerSpec` is `{dest, src, mode?}`.
- It throws `LayerError`, whose message starts with the vector's `error_prefix`, and on any failure it leaves no output.
- `baseFamily(paths: string[], platform): "static"|"cc"`.
- `elfInfo(path): {class, data, machine, interp}|null`.

### 7.1 Owner, group and time are zero
uid 0, gid 0, empty uname and gname, mtime 0. Bazel outputs carry the builder's uid and the build time. **Proof:** every vector. Two runs of every example gave identical digests (§15).

### 7.2 Sort order and parent directories
Entries sort by their path **without** the trailing `/`, by Unicode code point. That equals UTF-8 byte order, so a JS port must not use UTF-16 `.sort()`. Every parent directory is emitted, mode 0755. **Proof:** `sort-order-path-without-slash` (the order is `x`, `x.y`, `x/a`), `file-explicit-mode`.

### 7.3 Modes are normalised
- Directories are 0755 and kept links 0777.
- A file is 0755 if any `0o111` bit is set on the dereferenced file, otherwise 0644.
- `:MODE` (3 or 4 octal digits after the last `:`) applies only to a file source; on a directory it is an error.
- setuid, setgid and sticky bits are never written.

**Why:** Bazel output modes differ between sandboxed and local actions. **Proof:** `mode-normalised-from-any-x-bit`, `error-mode-on-directory`.

### 7.4 Symlinks, DAGs, cycles and collisions
- A **relative link that resolves lexically inside the source tree is kept**, and its target must exist. rules_python's venv `bin/python3 -> ../../../<interpreter>/bin/python3` must stay a link, because Python finds its prefix through it.
- **Absolute links** (Bazel's runfiles links into the execroot and the source tree) and **links that escape the tree** are dereferenced.
- **A directory reached twice through different links is copied at both paths.** That is a DAG, as in a pnpm `node_modules`.
- Only a directory that is **its own ancestor** is a cycle, and an error.
- A dangling link is an error, whether it would be kept or dereferenced. So is a special file, an unreadable directory, two specs writing the same path, and a file and a directory at one path (either order).

**Proof:** `tree-relative-symlink-kept`, `tree-absolute-symlink-dereferenced`, `tree-relative-symlink-escaping-dereferenced`, `tree-diamond-dag-copied-twice`, `error-dangling-symlink`, `error-dangling-in-tree-link`, `error-symlink-cycle`, `error-special-file`, `error-duplicate-entry`, `error-file-then-directory`, `error-directory-then-file`; recorded `py-runfiles-amd64` (exactly one kept link).

### 7.5 Bytes: ustar, pax only when needed
Python tarfile `PAX_FORMAT` writes 512-byte ustar headers:
- name[100];
- mode, uid and gid as 7 octal digits plus NUL;
- size and mtime as 11 octal digits plus NUL;
- the checksum as `%06o\0` and a space;
- typeflag `0`, `5` or `2`;
- linkname[100];
- `ustar\0` and `00`;
- uname, gname, devmajor, devminor and prefix all NUL.

A pax `x` header (`././@PaxHeader`, numeric fields 0, records `<len> path=…\n` then `<len> linkpath=…\n`) comes first **only** when a name or link name is over 100 bytes or not ASCII.
- A directory's pax path keeps its `/`.
- The ustar name field then holds the ASCII name with `?` replacements, truncated to 100 bytes.
- Non-UTF-8 names and files of 8 GiB or more are refused, so `hdrcharset` and the pax `size` record never occur.

The archive ends with two zero blocks and is padded to a multiple of 10240 bytes. **Why:** GNU long names and the ustar prefix split are other valid encodings with other bytes, so one has to be fixed. **Proof:** `long-path-pax-header`; recorded `py-runfiles-amd64` and `node-runfiles-arm64`.

### 7.6 Pack right after each build; the ELF guard; the base family
**Bazel reuses one output path for every `--platforms` value.** This is general Bazel behaviour, because the output directory is named after the host CPU. Seen in every example: rules_go used `…-ST-2c5af747e1f8/bin/server_/server` for both architectures, and Python, Node, cc and Rust used `darwin_arm64-fastbuild/bin`. So:
- The writer runs right after each `bazel build --platforms=<p>`, into `$RUNNER_TEMP/oci-d/<os>_<arch>/layer.tar`, with `--platform=<p>`.
- Every regular file that starts with an ELF header must be **64-bit little-endian** (EI_CLASS 2, EI_DATA 1) with `e_machine` 62 (amd64) or 183 (arm64).
- No file may be Mach-O: thin, or fat (`0xcafebabe` with 1-19 architectures; a Java class file has its version there, ≥ 45, and passes).
- **Base family:** over **every** ELF in the layer, a `PT_INTERP` of `/lib64/ld-linux-x86-64.so.2` (amd64) or `/lib/ld-linux-aarch64.so.1` (arm64) gives `cc`, and no `PT_INTERP` anywhere gives `static`. Any other interpreter (musl, a custom path), or no ELF at all, is an error.
- It is decided over all ELFs, not only the entrypoint, because the rules_js stub is static while the node it runs is not.
- For kinds with runfiles, the workflow appends `--build_runfile_links --remote_download_outputs=all`, so a repo rc with `--nobuild_runfile_links` or `--remote_download_minimal` cannot leave an empty tree.

**Proof:**
- `platform-elf-matches`, `error-platform-elf-wrong-arch`, `error-platform-elf32`, `error-platform-macho`, `error-platform-macho-fat`, `java-class-file-is-not-macho`;
- the 6 `interp` vectors;
- live: packing the arm64 Go output as amd64 failed with `wrong architecture: … e_machine 183, linux/amd64 needs 62`;
- the README proofs printed `static` for go and WORKSPACE, and `cc` for cc, rust, py and node.

### 7.7 The runfiles `MANIFEST` is skipped
The top-level `MANIFEST` of a source directory whose name (as given) ends in `.runfiles` is skipped. A nested `MANIFEST` and `_repo_mapping` are kept. The manifest maps runfiles to absolute output-base paths (1655 of 1669 lines in the Python example), so packing it gave `79be33dd…` and `4a763790…` for two checkouts of one commit. Without it, both give `3618dcd4…`. **Proof:** `runfiles-manifest-skipped`; recorded `py-runfiles-amd64`.

### 7.8 DEST rules
`//` is collapsed and a trailing `/` dropped. A `..` segment or a root-only DEST is an error. **Proof:** `dest-normalised`, `error-dest-dotdot`.

### 7.9 What crane and `config.ts` own
- **crane** owns gzip, `diff_ids`, the base's `history` and `created`, and the platform. So **the crane pin (v0.22.1) is part of the reproducibility contract**, and a crane bump is reviewed like a vector change.
- **`config.ts`**, specified by `proof/oci_config.py` and its `config` vectors, owns:
  - Entrypoint, which **clears Cmd** unless Cmd is given;
  - Cmd;
  - User, `"65532:65532"` by default;
  - Env, where a key already in the base's Env is replaced in place and a new key is appended;
  - WorkingDir;
  - ExposedPorts, merged as `{"8080/tcp": {}}`.
- The config blob is compact JSON in the input's key order, named `sha256:<hex>`. `manifest.json` gets `RepoTags: []`. Layers are streamed byte for byte, and members sorted with mode 0644, uid 0 and mtime 0.

## 8. Mode selection: `packaging: auto`

**Preflight (step 0)** runs before any Bazel command, because Bazel writes a `MODULE.bazel` whenever Bzlmod is on and none exists, on Bazel 7 and 8 too. It reads:
- `.bazelversion`;
- MODULE vs WORKSPACE;
- rules_docker, rules_img and Nix image builders, which are refused.

After every Bazel call, `git status --porcelain` in `context` must show no new `MODULE.bazel` or `MODULE.bazel.lock`.

| Step | Check | Result |
|---|---|---|
| 0 | Preflight | refuse B, C, or WORKSPACE on Bazel 9, with a message |
| 1 | `bazel-targets` set | those targets (§9.1); each leg's mode comes from its kind |
| 2 | root images (§3 A) | A, one leg each |
| 3 | binaries (§3 D discovery below) | D, one leg each |
| 4 | nothing | **fail** on `push` and `release` events (message: set `packaging: none` for a library repo); on `pull_request`, warn and run `bazel-test` |

E is **never** chosen by `auto` (round-2 RM10). A repo with both images and bare binaries publishes the images, and the summary lists "binaries found, not published: //x:y (go_binary); list them in bazel-targets to publish them too". The run summary prints the resolved mode, the targets and the suffixes, and the Vionix onboarding PR pins them.

**Binary discovery:**
```
let b = kind("^(go_binary|java_binary|py_binary|cc_binary|rust_binary|js_binary) rule$", //...) in
  $b except attr(testonly, 1, //...) except attr(tags, "\bmanual\b", //...) except attr(linkshared, 1, //...)
     except (labels(tools, //...) + labels(exec_tools, //...) + labels(tool, //...))
```
- The last line drops only binaries used **as tools**: `genrule` `tools`, `run_binary` and `js_run_binary` `tool`. A binary that a `filegroup`, `pkg_tar` or `alias` references stays a deployable (round-2 RM13).
- Macros are transparent to `query`.
- An `alias` given in `bazel-targets` is resolved with `cquery --output=label_kind`.

## 9. Several targets: compose-like selection (decision 4)

### 9.1 Selection

Owner: "just like docker-compose with multiple services, the build will be asked to be generated for 1 service or multiple". **`docker buildx bake` with no target builds every buildable service.** Verified with buildx v0.36.1:
- with two `build:` services and one `image:`-only service, the default group was the two buildable ones;
- naming one built only that one;
- an unknown name failed with `failed to find target nosuch`.

| `bazel-targets` | Behaviour |
|---|---|
| empty (**the default**) | **Discovery runs**, and every root image (A) or every discovered binary (D) is a leg, as bake builds every service |
| set | exactly those targets |

**`bazel-image-target` changes from default `//:image` to default `""`** (round-2 RB3). A reusable workflow cannot tell a default from a value the caller set, so with `//:image` as the default, discovery could never run.
- If set, it is a one-line `bazel-targets`.
- Impact: a caller that relied on the implicit `//:image` and has **only** that image sees no change, because discovery finds it, the leg's suffix is `""`, and the image name is the same.
- A caller with `//:image` **plus other images** now publishes all of them, which is decision 4. Setting `bazel-image-target: //:image` keeps the single image. This is in §11, with a release note.

**`bazel-targets` format:**
- One label per line. Blank lines and `#` comments are skipped, CRLF is stripped, and leading and trailing spaces are trimmed.
- A line is `<label>[=<suffix>]`, split on the **last** `=` only when what follows matches the suffix regex. `=` is legal in target names.
- Labels must match `^//[A-Za-z0-9_./+-]*:[A-Za-z0-9_./+=,@~-]+$`: absolute, in the main repo, no patterns, no `@repo//`.
- A duplicate label, more than **32 legs** (well under GitHub's 256-job matrix limit), or a label `bazel query` cannot find all fail `discover` with `bazel-targets: <label> does not exist` (or the matching message).
- An explicit target that discovery would exclude (manual, testonly, a tool, an in-repo base) is allowed, with a warning.

**Image name:** `<registry>/<owner>/<repo>[/<image-name-suffix>][/<leg-suffix>]`. A single leg has suffix `""`, which is today's name.

**Leg suffix:**
1. the package path with `/` replaced by `-`;
2. when two legs share a package, every leg of that package gets `-<target>`;
3. the root package gives `""` for a single leg, otherwise the target name;
4. an explicit `=suffix` wins.

It must match `^[a-z0-9]+([._-][a-z0-9]+)*$` and be unique, or `discover` fails. The push job re-validates it (§5.3).

**D image config is shared by all legs** of one call: `base-image`, `entrypoint`, `cmd`, `image-env`, `workdir`, `exposed-ports`. A repo whose services need different config uses one caller job per service, the same pattern as one `docker-multiarch-cicd.yaml` call per compose service.

`docker-multiarch-cicd.yaml` differs: its compose/metadata action fails on several services with no `docker-compose-target-service`. Aligning it with bake is a follow-up (§17); it is not in §13.

### 9.2 Outputs and aggregation

| Thing | Rule |
|---|---|
| Scalar outputs (all 8) | `short_sha` and `effective_ref` are always set, because they do not depend on the leg. `image_tag`, `image_base`, `image_ref`, `image_digest`, `build_identity` and `builder_id` are set **when there is exactly one leg**. With several legs they are empty, and the summary points to `images`. |
| `images` output | JSON `{"<leg-suffix>": {target, mode, image_tag, image_base, image_ref, image_digest, build_identity, builder_id}}`, plus `count`. The `images` job assembles it from one `leg-<suffix>.json` artifact per push leg (matrix jobs cannot set per-leg outputs). |
| PR comment | One sticky comment with a row per leg. The marker changes from `oci-meta: <image-name-suffix>` to `oci-meta: <image-name-suffix>/legs`. The delete-and-recreate step also deletes the old marker, so no duplicate is left on PRs that are open during the switch (§11). |
| `slsa-report` | One job after `images` that loops over its legs: it verifies each leg's provenance and fails if any fails |
| `github-release` | After `slsa-report` passes (as today). One release, with a table of every leg's `image_ref`. |
| `pr-delete` | It deletes only this workflow's packages for the PR: names matching `^<repo>(/<image-name-suffix>)?(/[a-z0-9._-]+)?/pr/<N>$`, with the `image-name-suffix` part literal when it is set. It lists them through the org endpoint or, for a user-owned repo, the user endpoint (`github.event.repository.owner.type`), as `delete.ts` does today. |
| Failure | `fail-fast: false`. One failed leg fails the run, the other legs still publish, and `images` runs with `if: always() && !cancelled()` and reports every leg's status. |
| Cache | Key `oci-bazel-<os>-<arch>-<context>-<hash(.bazelversion, MODULE.bazel.lock \| WORKSPACE + WORKSPACE.bazel)>-<leg-suffix>-${{ github.sha }}`, restore-keys `oci-bazel-<os>-<arch>-<context>-<hash>-<leg-suffix>-` and then `…-<hash>-`. The **sha stays** (round-2 RM6), because cache keys are immutable. **Only `ref-build` events save**; `pr-build`, `release-build`, `discover` and `bazel-test` restore only. That bounds the 10 GB budget to one entry per leg per default-branch commit, and older ones age out. The same formula is used in every job. |
| Artifacts | `retention-days: 1`, named `oci-<run_id>-<attempt>-<leg-suffix>` |

### 9.3 The job graph (round-2 RB2)

| Job | Tier | `if:` | `needs:` | `permissions:` | `strategy` | Outputs |
|---|---|---|---|---|---|---|
| `discover` | untrusted | not a closed PR; `builder == 'bazel'` | — | contents, packages: read | — | `legs` (JSON), `count`, `mode` |
| `bazel-build` | untrusted | `needs.discover.outputs.count != '0'` and mode ≠ none | `discover` | contents, packages: read | matrix `leg: fromJSON(needs.discover.outputs.legs)`, `fail-fast: false` | artifact per leg |
| `bazel-test` (mode F, and PRs with nothing found) | untrusted | mode == none | `discover` | contents: read, checks: write (junit-report) | — | — |
| `nix-image` | untrusted | `builder == 'nix'` (unchanged) | — | contents: read | per platform | artifact |
| `pr-build` | **trusted** | PR, not closed, and `needs.discover.outputs.count != '0' \|\| inputs.builder != 'bazel'` | `[discover, bazel-build, nix-image]` (`!cancelled()`, each success or skipped) | contents: read, packages: write, id-token: write, attestations: write, artifact-metadata: write, pull-requests: write | matrix `leg: ${{ fromJSON(inputs.builder == 'bazel' && needs.discover.outputs.legs || '[{"suffix":"","mode":"nix"}]') }}`. When `discover` is skipped (nix, bazel-nix), this is the fixed one-leg fallback. `fail-fast: false`. | `leg-<suffix>.json` artifact |
| `ref-build` | **trusted** | push to a branch, and the same `count` guard | same | contents: write, packages: write, id-token: write, attestations: write, artifact-metadata: write, pull-requests: write | same | same |
| `release-build` | **trusted** | tag `v*`, and the same `count` guard | same | same as `ref-build` | same | same, plus the Docker Hub mirror per leg |
| `licenses` (§10.9) | trusted | PR, not closed | `[discover, pr-build]` | contents: read, packages: read, pull-requests: write | matrix `leg` | the PR check `🧾 licenses (<suffix>)` |
| `images` | trusted | `always() && !cancelled()` | `[discover, pr-build, ref-build, release-build]` | contents: read, pull-requests: write | — | `images`, `count`, and the 8 scalars |
| `slsa-report` | trusted | ref or release builds succeeded | `[images, ref-build, release-build]` | as today | — | — |
| `github-release` | trusted | release succeeded and slsa passed | `[release-build, slsa-report, images]` | contents: write | — | — |
| `pr-delete` | trusted | closed PR | — | packages: write | — | — |

**The `count` guard** keeps a matrix over `[]` (mode F, or nothing found on a PR) from failing the job: the trusted jobs are skipped, and `images` reports `count: 0`. **A `needs.<job>` reference must name a direct dependency.** The rev. 2 example's `push` read `needs.discover` without needing it; here every reader lists `discover` in `needs`.

Event gating is unchanged from main: one chain, with the three event jobs as the trusted tier.

## 10. Cross-cutting rules

### 10.1 `.bazelversion`
`tools.ts` pins exactly 7.7.3 and 9.3.3. Make the file required in two steps, as its own PR: first a notice for one release, then a failure. Add the **8.x checksum** (8.9.0) to `BAZEL_SHA256`.

### 10.2 WORKSPACE (decision 8)
WORKSPACE without `MODULE.bazel` is supported on Bazel 7 and 8 only. On 8 the workflow passes `--enable_workspace`, plus `--noenable_bzlmod` unless the repo's rc sets it. On 9 it is refused with https://bazel.build/external/migration. A hybrid repo is Bzlmod. The cache-key hash is `.bazelversion + WORKSPACE + WORKSPACE.bazel` (§9.2).

### 10.3 Remote cache and execution (decision 7)
The owner said: "not at this version, allow it if it independent from the github-platform itself". So:
- github-platform provides no remote cache, no RBE, no credentials and no input.
- **A repo's own `.bazelrc` remote settings are left as they are.** They work only if they need nothing from github-platform: the environment is scrubbed, so a setting that expects a credential fails, and the repo must keep a build that succeeds without it.
- On `pull_request` events the workflow adds `--noremote_upload_local_results`, so a PR cannot write into the repo's shared cache.

The rev. 2 `bazel-repo-remote-cache` input and the forced `--remote_cache=` are withdrawn (round-2 RM11).

### 10.4 Target platforms (phase 1)
1. A `bazel-platforms` input, one `linux/<arch>=<label>` per line.
2. Otherwise the repo's own `//:linux_amd64` and `//:linux_arm64`, which every example defines.
3. Otherwise fail, naming the input.

Canonical rules_go labels (`@@rules_go+` on Bazel 8+, `@@rules_go~` on 7, `@@io_bazel_rules_go` on WORKSPACE) and injected `platform()` repositories are a follow-up. `linux/arm64/v8` counts as `linux/arm64` (PR 84). The base index must contain every requested platform.

### 10.5 One runner, hermetic cross-builds
- **Toolchains.** cgo, cc and rust need a hermetic cross toolchain in the repo. The ELF guard catches a wrong-CPU or a host binary.
- **Runner C toolchain.** On a Linux host, rules_go still resolves a C toolchain for the host-CPU target even with `pure = "on"`. In a container without gcc, the linux/arm64 build failed at `local_config_cc`. GitHub's Ubuntu runners have gcc.
- **Checks not covered.** JNI libraries inside a jar are not checked. Checking the base's glibc against the binary's highest `GLIBC_x.y` is a follow-up.

### 10.6 Python wheels
`pip.parse` "by default does not provide cross-platform building support" (https://github.com/bazel-contrib/rules_python/blob/main/docs/pypi/download.md). The repo must configure cross-platform resolution itself. The ELF guard refuses wrong-arch `.so` files.

### 10.7 Stamping (decision 9)
The attestation binds the digest to the workflow, the commit and the run, so it needs no stamp. Stamping would embed volatile data and break the bit-identical digests that make the attestation checkable. The rules:
- `--nostamp` is passed explicitly.
- The commit goes into the **TS-built index's annotations** (§5.2) for D and nix, and into the provenance for A and E.
- If stamping is ever needed, it must use `STABLE_*` commit keys only, never time.

### 10.8 Shape E (explicit, §13 step 8)
- **Builder.** A `docker-container` builder pinned by digest, running in the **untrusted** tier: `RUN` steps are repo code.
- **Output.** `--output type=oci,dest=<dir>,tar=false,rewrite-timestamp=true --provenance=false --sbom=false`.
- **Epoch.** `SOURCE_DATE_EPOCH` is the head commit's `%ct` (the PR's head SHA).
- **FROM.** Must be pinned by digest.
- **QEMU.** Set up only when the final stage has a `RUN` for a foreign architecture. That revises the workflow header's "no QEMU" for E only.
- **docker-review.** The workflow has no docker-review job; E adds the hadolint/docker-review step from `docker-multiarch-cicd.yaml`.
- **Mismatches.** `packaging: dockerfile` with no Dockerfile, or one that does not `COPY` from `dist/`, fails with a message.

### 10.9 The licence check: a shared action, run as a PR check (owner decisions L-a..L-d)

**What and where.**
- It is the composite action **`actions/licenses/check/action.yaml`** in github-platform: its own category, alongside `actions/oci/` and `actions/test/`.
- The logic is `actions/licenses/check/license.ts`, run by `actions/github-script`, with no npm dependencies. The tests are `license.test.ts` (`node:test`).
- It runs as a **PR check on the SBOM of the image the PR built**. It is **not** a pre-push gate and not part of the push order. Owner: "when before it is pushed is impossible... it needs to run in PRs with a PR check... create a shared action under github-platform that checks for licenses".
- The rules come from the owner's in-session answers of 2026-12-02 (§17 L-a..L-d), recorded for the platform in https://github.com/planeodev/planeo-infra/pull/752.

**Inputs**

| Input | Default | Meaning |
|---|---|---|
| `sbom` | `""` | One or more SBOM paths, one per line: SPDX 2.3 JSON (what `anchore/sbom-action` writes in this repo) or Syft JSON. One per platform. |
| `image` | `""` | Used when `sbom` is empty: an image ref by digest. For an index, **every platform** is scanned. The action generates each SBOM with `anchore/sbom-action@f5e124a5e5e1d497a692818ae907d3c45829d033` (v0.17.3, the pin `oci-build-cicd.yaml` uses), `format: spdx-json`, `--platform <p>`. |
| `distribution` | `internal` | `internal` (the image runs on our servers) or `shipped` (it is delivered to customers, on-prem or distributed) |
| `allowlist` | `""` | An extra allowlist file in the caller's repo, merged over the action's reviewed `allowlist.json` (the caller's entries win). |
| `mode` | `enforce` | `enforce` fails the step on a `fail` verdict; `report` never fails and only writes the summary |
| `comment` | `true` | One sticky PR comment, marker `<!-- licenses:check:<image or sbom> -->` |

**Outputs**
- `result`: `pass` or `fail`;
- `packages`, `failed`, `reported`, `allowlisted` and `unknown`: counts;
- `report`: the path of a JSON report with the same shape as `expected.json`'s cases;
- `summary`: the Markdown table, also written to the job summary.

The table has one row per package that is not a plain `pass`: package, type, version, verdict, reason, and the allowlist reason where it applies.

**Rules.** Each package's licence terms are the SPDX and `LicenseRef-*` ids of its licence fields, with `X WITH Y` kept together. A Debian package lists the **union** of every file's licence, so a term is evidence, not the shipped binary's licence. The first rule that matches wins:

| # | Case | `internal` | `shipped` |
|---|---|---|---|
| 1 | `(purl type, name)` is in the allowlist (owner L-a: "yes good") | pass | pass, **unless the entry says `only: internal`, which then fails** (Sleepycat `libdb5.3t64`) |
| 2 | any `GPL-3.0*` term without an exception that attaches to GPL-3 (`GCC-exception-3.1`, `Autoconf-exception-3.0`, `Autoconf-exception-generic-3.0`, `Bison-exception-2.2`), or any `AGPL-3.0*` term. `Classpath-exception-2.0` (a GPL-2.0 exception) and `LLVM-exception` (an Apache-2.0 exception) **do not count**. | **fail** | **fail** |
| 3 | `Sleepycat` (owner L-c: "if it is running in our server for this one we can keep... as we are not distributing we are fine") | pass | **fail**: strip it, use a base without it, or show that the app does not link it, with an allowlist entry and its reason |
| 4 | `LGPL-3.0*` | OS package (deb/rpm/apk: a dynamically linked shared library): pass. golang/cargo (statically linked): report. Others: report. | OS package: pass. golang/cargo: **fail**. Others: report. |
| 5 | no licence (`NOASSERTION`, none, or Syft's `LicenseRef-<sha256>` for an unparsed copyright file) (owner L-b: "dont fail on unknown licenses as we cannot control everything") | report | report |
| 6 | anything else | pass | pass |

This means GPL-3 code linked into an application without a licence in its SBOM metadata passes as "unknown". That is the stated limitation of L-b. Build-only tools (toolchains, buildx, QEMU) are out of scope, because they are not shipped in the image: the rule covers code we write, fork, embed, link or ship.

**The allowlist** ([`proof/licenses/allowlist.json`](proof/licenses/allowlist.json), which moves to `actions/licenses/check/allowlist.json`) has 13 reviewed entries:
- each gives the package, the licence of the binary it ships, the reason, and the bases it was checked on (§10.12);
- it covers `libc6`, `libc-bin`, the four GCC-runtime packages, `libfreetype6`, `liblcms2-2` and `libuuid1` (java21), plus `libffi8`, `liblzma5`, `libnsl2` and `libdb5.3t64` (`only: internal`) from python3-debian13;
- it changes only by a reviewed PR, and a base bump re-runs the check.

**Wiring**
- **`oci-build-cicd.yaml`:**
  - a `licenses` job (§9.3) runs on PRs over each leg's `image_ref` (every platform);
  - new workflow inputs `license-distribution` (default `internal`) and `license-check` (`enforce` \| `report`, default `report` for one release, then `enforce`, §11);
  - in `ref-build` and `release-build`, the action runs in `report` mode on the untagged digest (§5.2 step 2), for the summary only.
- **`docker-multiarch-cicd.yaml`:** the same `licenses` job after `pr-build`, on its PR image ref, with the same two inputs.
- **Any other caller** adds a job:
  ```yaml
  licenses:
    needs: build
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    permissions: { contents: read, packages: read, pull-requests: write }
    steps:
      - uses: ohanalabs-ai/github-platform/actions/licenses/check@main
        with: { image: "${{ needs.build.outputs.image_ref }}", distribution: shipped }
  ```

**Test fixtures and the contract.**
- [`proof/licenses/fixtures/`](proof/licenses/fixtures/) holds:
  - **the real `cc-debian13` SBOM** from the round-2 verifier: `cc-debian13.syft.json`, Syft 1.57.1, the digest `29ee7076…`, verbatim;
  - SPDX fixtures (packages verbatim, files and relationships removed) of `cc-`, `static-`, `java21-`, `nodejs24-` and `python3-debian13` at the §10.12 digests;
  - `synthetic.spdx.json`, with 10 rule cases.
- [`proof/licenses/expected.json`](proof/licenses/expected.json) gives, for every fixture under both distributions, the result, the counts, and **every package's verdict and reason**. `license.test.ts` must reproduce it exactly.
- The reference is [`proof/licenses/license_check.py`](proof/licenses/license_check.py) (`--write-expected` regenerates). Like the layer reference, it never runs in CI.

Recorded results:

| Fixture | `internal` | `shipped` |
|---|---|---|
| cc-debian13 (SPDX and Syft JSON) | pass (14 packages, 5 allowlisted) | pass |
| static-debian13 | pass (6) | pass |
| java21-debian13 | pass (26: 8 allowlisted, 2 unknown reported: `libcrypt1`, `jrt-fs`) | pass |
| nodejs24-debian13 | pass (15, 1 unknown: `node`) | pass |
| python3-debian13 | **fail**: `libreadline8t64` (gpl3) | **fail**: `libreadline8t64` (gpl3), `libdb5.3t64` (allowlisted-internal-only) |
| synthetic | **fail**: GPL-3 Go module, AGPL npm package, `GPL-3.0-only WITH LLVM-exception`; reported: LGPL-3 Go module, unknown | **fail**: the same, plus Sleepycat and the static LGPL-3 Go module |

**The coverage gate (PR 84).** Syft 1.57.1 on the D example images (application purl types only, `APP_PURL_TYPES`):

| Example | Application packages |
|---|---|
| go (both platforms) | 2: `pkg:golang/server` and `pkg:golang/stdlib@1.26.11`. rules_go 0.65 embeds build info, which settles the round-2 question. |
| java | 2: `server_deploy`, and `jrt-fs` from the base |
| py | 1: `pkg:pypi/pip@26.2.2`, bundled in the hermetic interpreter |
| cc, rust, node | **0**. Node has no npm dependencies here. |

So D sets the default `sbom-min-app-packages` per kind:
- **1** for go, java and py;
- **0** for cc, rust and node, with a summary note that the CVE scan then covers only the base. A Node repo with npm dependencies should set it to 1.

The gate and the licence check run on **every platform** of the index, not one.

### 10.10 Private bases
Bazel uses the credential helper (§6) and crane uses a step-scoped docker config, both with the read-only token. `--registry` and `--downloader_config` (private BCR, `http_archive` mirrors) are a separate issue.

### 10.11 Timeouts
For Python and Node layers (120-280 MB), set `github-job-timeout-minutes: 45`.

### 10.12 The base-digest table (decision 10)
The file is **`actions/oci/bases.json`**, created in §13 step 3. JSON, so that the watch can read and write it. A bump is a PR from the **upstream-release-watch** capability ([`products/devsecops-github/capabilities/upstream-release-watch.md`](../devsecops-github/capabilities/upstream-release-watch.md)). The PR updates the index digest and both platform digests, re-runs the example legs and the licence check, and **changes every D image digest**. The current pins, all equal to the live `:nonroot` tags on 2026-12-02:

| Base | Index (pinned) | linux/amd64 | linux/arm64/v8 |
|---|---|---|---|
| `gcr.io/distroless/static-debian13:nonroot` | `sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5` | `sha256:89e00a7e78df216bcbf495e7f43135f03ddbd3e98024a4104731872d6c8cf3c6` | `sha256:1bc76f0b74a48a40fc9856f2d412d6dded9c796c5bd36d7a3f4381f24b5f6bd3` |
| `gcr.io/distroless/cc-debian13:nonroot` | `sha256:29ee70762214fe8190cea04ef1c0a84a8365879e047ce8f911ae5a5ab2355fa2` | `sha256:183a1ca2168a459d8579d0cbaa83b70e85a574616c44bee6f923f740f945756c` | `sha256:519ca6af66fd5f8e6b95e85edac567ccd74609ceb7f65702d9656b19fe73127f` |
| `gcr.io/distroless/java21-debian13:nonroot` | `sha256:128bd878463537eef7771b50fecf68faace9089f654a2d233f1c4f344e6817d9` | `sha256:1e7fd46ddab28fa4d991874ad598666cf5890f4fc47b9f4cd12366698fa18701` | `sha256:1b35b67e6478731e1b25726990c5055b50442aa2debabc6b9d739c7a3dfbe22a` |
| `gcr.io/distroless/nodejs24-debian13:nonroot` | `sha256:8beef58914f2d015cc01f24e8b004761363b7613163049cb7b751eb475cfe5a7` | `sha256:f9f75f48618a01ccf6871e0781f0381700b974943d703f17b26dec3dd6cec51f` | `sha256:115f1825584c4859671c5292609e55794b5f3830c52eb4d001949bfd8270395b` |

The push job's base check (§5.3) compares each archive's leading `diff_ids` with the platform digest's config.

### 10.13 Lockfile
- With a committed lock: `--lockfile_mode=error`, placed after `bazel-args`.
- **Without a lock** (Bzlmod): `--lockfile_mode=off` and a warning, so Bazel writes no lock and the `git status` guard stays quiet. This is today's warning path, kept (round-2 RM9).

## 11. Rollout and compatibility

| Change | Effect | Rollout |
|---|---|---|
| `bazel-image-target` default `//:image` → `""` (discovery) | No change for a repo whose only image is `//:image`. A repo with `//:image` **plus other images** publishes all of them. | Release note; `bazel-image-target: //:image` keeps one image |
| The TS-built index with annotations | **nix index digests change** once; A/E unchanged | Release note |
| Provenance attested after the SBOM step | Attestation order only | None |
| `.bazelversion` required | Today a warning | A notice for one release, then a failure |
| `--nostamp`, `--noannounce_rc`, PR `--noremote_upload_local_results` | A repo that relied on `build --stamp` changes | Release note |
| `--lockfile_mode=error` after `bazel-args` | A caller's own `--lockfile_mode` in `bazel-args` is overridden | Release note; lockless repos keep the warning (§10.13) |
| Matrix check names and the PR comment marker | Required checks change for repos with several legs; old comments are deleted by the new step | One-time branch-protection update |
| Licence check | A new PR check | `report` for one release, then `enforce` |

## 12. The minimum configuration

### 12.1 Inputs (★ new)

| Phase | Input | Default | Format |
|---|---|---|---|
| 1 | ★ `packaging` | `auto` | `auto` \| `image` \| `binary` \| `dockerfile` \| `none`. **`binary` and `dockerfile` fail with "not available yet" until their steps ship.** |
| 1 | ★ `bazel-targets` | `""` | §9.1 |
| 1 | `bazel-image-target` | **`""`** (was `//:image`) | a label; a one-line `bazel-targets` |
| 1 | ★ `bazel-platforms` | `""` | one `linux/<arch>=<label>` per line |
| 1 | ★ `license-distribution`, ★ `license-check` | `internal`, `report` | §10.9 |
| 3 (D) | ★ `base-image` | from `bases.json` and the base family | `<ref>@sha256:<64 hex>` |
| 3 (D) | ★ `entrypoint`, ★ `cmd` | per kind (§3 D) | JSON array |
| 3 (D) | ★ `exposed-ports` | `""` | comma-separated, e.g. `8080/tcp` |
| 5 (D) | ★ `image-env`, ★ `workdir` | `""` (js: `BAZEL_BINDIR=.` and the runfiles root) | `KEY=value` per line; an absolute path |

These were **dropped** from rev. 2: `bazel-config` (use `bazel-args: --config=ci`), `java-version` (read `--java_runtime_version` from the repo's rc, default 21), `bazel-repo-remote-cache` (§10.3), and `dockerfile` and `dockerfile-stage-dir` (fixed: `Dockerfile` and `dist`).

### 12.2 Decision table

| Repo shape | Example | resolves to | Caller sets |
|---|---|---|---|
| Only `//:image` | `bazel/` | image, 1 leg | nothing |
| Several images (with or without `//:image`) | `bazel-multi-image/` | image, one leg each | nothing; `bazel-image-target: //:image` for one only |
| One or more binaries | `bazel-{go,java,py,cc,rust,node}-binary-only/` | binary, one leg each | nothing |
| Images and binaries | — | image (the binaries are listed as not published) | `bazel-targets` with both, to publish both |
| Bazel output + Dockerfile | `bazel-dockerfile/` | — | `packaging: dockerfile` + `bazel-targets` |
| Library | — | fails on push | `packaging: none` |
| WORKSPACE, Bazel ≤ 8 | `bazel-workspace-legacy/` | as its shape | nothing |

### 12.3 Caller snippets

```yaml
# Zero inputs: every root image or binary under the repo root is a leg
    uses: ohanalabs-ai/github-platform/.github/workflows/oci-build-cicd.yaml@main
    secrets: inherit
```

```yaml
# //:image plus other images, publish only //:image (the old behaviour)
    with: { bazel-image-target: "//:image" }
```

```yaml
# two services out of several binaries, with names
    with:
      bazel-targets: |
        //cmd/api:api=api
        //cmd/worker:worker=worker
      exposed-ports: 8080/tcp
      license-distribution: shipped     # an on-prem product
```

```yaml
# a library repo
    with: { packaging: none }
```

## 13. Build order and test plan

| # | Step | Files | Named tests | Acceptance |
|---|---|---|---|---|
| 1 | Preflight, discovery, tiers, compose selection | `detect.ts`, `discover.ts`, `build.ts` (env allowlist, flag order, lockfile rule, `bazel shutdown`), `tools.ts` (`crane-only`), the yaml (`discover`, `bazel-build`, the trusted event jobs, `images`) | detect: workspace/hybrid/bzlmod; discover: 0/1/many images, base excluded, manual/testonly, `apko_image`, `oci_push` roots, alias; `bazel-targets`: label regex, `=` split, comments/CRLF, duplicate, >32, missing target; suffix: package/shared/root/explicit/invalid/duplicate; env: no `*_TOKEN` reaches Bazel; legs re-validated in the push job | `bazel/` with no inputs publishes the same name; `bazel-multi-image/` publishes `…/api` and `…/worker`; no `MODULE.bazel` is created |
| 2 | Push sequence and outputs | `push.ts` (`publish`, `tag`), `registry.ts` (token flow, index PUT), `vars.ts`, `comment.ts`, `delete.ts`, `slsa.ts`, `release.ts` | index JSON bytes and digest; PUT digest = computed; tags only after gates; `images` and the 8 scalars for 1 and for 2 legs; pr-delete name regex incl. `image-name-suffix`; marker migration | the nix example's index has the annotations; a failed gate leaves no tag |
| 3 | Mode D (i): Go and Java; `bases.json` | `layer.ts` (extends `tar.ts`), `elf.ts`, `config.ts`, `bases.json`, `build.ts` | **every synthetic, interp and config vector**; base `diff_ids` check | the recorded go and java layer vectors on a **Linux runner**; `/healthz` ok for the runner's architecture on `ubuntu-latest` and on `ubuntu-24.04-arm` (one smoke job each) |
| 4 | **Licence check** | `actions/licenses/check/{action.yaml,license.ts,license.test.ts,allowlist.json,fixtures/}`, the `licenses` job in both workflows | **every case of `expected.json`** | the python3-debian13 fixture fails as recorded; cc/static/java21/nodejs24 pass |
| 5 | D: Python and Node | `layer.ts` (runfiles flags), `build.ts` | the py and node recorded vectors; venv-path check; a bash js launcher is refused | the py `3618dcd4…` and node `30906d94…` layers on Linux |
| 6 | D: cc and Rust | `build.ts` (the family from the ELF) | the cc and rust recorded vectors | cc `4084d185…` and rust `06eafc06…` on Linux, or new Linux digests recorded |
| 7 | F, `.bazelversion` notice, WORKSPACE guard, 8.x checksum | `detect.ts`, `tools.ts`, the yaml (`bazel-test`) | none: no publishing legs, slsa skipped; workspace on 9 refused; workspace on 8 flags | `bazel-workspace-legacy/` on 7.7.3 and an 8.9.0 copy |
| 8 | E (explicit) | `build.ts`, the yaml | stage-dir detection; `bazel-bin` refused; FROM digest; QEMU only for `RUN` | two runs of one commit give the same digest |

The bake-like default for `docker-multiarch-cicd.yaml`, rules_img and the aspect (iii) are follow-ups in §17. They are not steps here.

## 14. Vionix

The workflow's runtime `bazel query` is authoritative, and nothing here depends on Vionix. What the onboarding PR needs is a **requested Level 1 extension**: a BUILD/`.bzl` load and call scan, plus Dockerfile and `.bazelrc` parsing. WORKSPACE parsing (signal B) and adoption PRs are separate items. The extension gives an input to the PRD's NL5 but does not close it. Follow-up: file it as a Vionix issue (§17).

## 15. Examples and proof

Branch `feat/bazel-shapes-examples` of https://github.com/ohanalabs-ai/bazel-nix-go-service-example. Every README proof block now follows **the CI path of §5**:
- fetch `oci_layer.py` and `oci_config.py` at `d951c13` and check their sha256;
- the layer, with `--platform` and `--interp`;
- `crane append -o` to an archive, then `oci_config.py`, then `crane digest --tarball`;
- `crane push <archive> <repo>@<digest>`.

Only the index is written locally by `crane index append -t`; in CI it is `registry.ts`. Every block was run **verbatim twice**: both runs gave identical digests, and `/healthz` returned `ok` on linux/amd64 and linux/arm64 as 65532. The rev. 2 digests came from `crane mutate` and are superseded.

The table below is filled from those runs:

| Directory | Bazel | Layer amd64 / arm64 | Index (README run) | Base family |
|---|---|---|---|---|
| `bazel-go-binary-only/` | 9.3.3 | `1a52c1e4…` / `b32ea6d3…` | `fb2936cbcabed311ab95c2b6b7988f479df75db8cd47b16ca96697aae76d4428` | static |
| `bazel-java-binary-only/` | 9.3.3 | `47488372…` (both) | `e666bdb881f256b8d158621c7ac01eadb1c3a0018f98cf3a33ad51afd9cbfaa7` | — (jar) |
| `bazel-cc-binary-only/` | 9.3.3 | `64d7fee1…` / `4084d185…` | `186842a50fa8dd21a35f04b93aa4cfb10572baea8f7ebba1ae873e145da358f5` | cc |
| `bazel-rust-binary-only/` | 9.3.3 | `06eafc06…` / `4b875620…` | `c6210c553d81868a7f7e9d70cd87faba18178a1cf15d14642fe2d8f1c91eaac1` | cc |
| `bazel-workspace-legacy/` | 7.7.3 | `f40ba44c…` / `e1636f30…` | `af1812c295346d992be30040b90bfa99db4db39891538a1b1a86ef741fd37c20` | static |
| `bazel-node-binary-only/` | 9.3.3 | `14d1bc44…` / `30906d94…` | `8219dab83c37d7db33de958c55639f5d63bf62018aa28e21d7a6a5efe9dc2a5e` | cc |
| `bazel-py-binary-only/` | 9.3.3 | `3618dcd4…` / `4a39f9dc…` | `167b402cc049c93c9e0d16a2a978c5e173eb9dd673800868c43857bdd06042f3` | cc |
| `bazel-multi-image/` (A) | 9.3.3 | rules_oci | api `0f7df7fd…`, worker `5c1f8c5e…` | — |
| `bazel-dockerfile/` (E) | 9.3.3 | buildx | `a53a5af4…` (fixed epoch) | — |

**Linux host.** In a `debian:trixie-slim` linux/arm64 container with bazelisk v1.31.0 (sha256 checked), the Go example built **the same binary and the same layer as macOS**: linux/amd64 `b400d45d…` and layer `1a52c1e4…`. - linux/arm64: also **the same binary and layer as macOS** (`ba396c71…`, `b32ea6d3…`), once gcc was installed: rules_go needs a host C toolchain for the host-CPU target (§10.5).
- Rust on the same Linux arm64 host: linux/arm64 built with zig linking both the target and rules_rust's exec tools (round-2 RM16). The binary differs from macOS (`383eec4e…` against `b5a31003…`), so the Rust layer is reproducible per host, not across hosts. The linux/amd64 build died with a Bazel server crash in the memory-limited container and was not completed. That is untested here, and it is §13 step 6's acceptance on a GitHub runner.

**Examples in other PRs.** `bazel-rust-crate-lock/` (a Rust Cargo.lock) and `bazel-rules-js-pnpm/` (a pnpm lock) are **planned in other PRs** and are not in PR 5.

## 16. Licences

The tools and rules used (Bazel, the rule sets, crane, ko, distroless build files, BuildKit) are Apache-2.0, except hermetic_cc_toolchain, zig and nixpkgs (MIT). python-build-standalone's tooling is MPL-2.0. Its interpreter is PSF-2.0 plus bundled libraries, uses libedit rather than readline, and disables `_gdbm` (`docs/running.rst`, "Licensing").

Base packages, as Syft 1.57.1 reports them. The full rows are in `proof/licenses/expected.json`.

| Base | GPL-3/AGPL/Sleepycat terms | Verdict |
|---|---|---|
| `static` | none | pass |
| `cc` | `libc6` (GPL-3 and LGPL-3 terms: the union of glibc's copyright); GCC runtime: no licence id | pass via the allowlist |
| `java21` | `libc6`, `libc-bin`, `libfreetype6`, `liblcms2-2`, `libuuid1`; the Temurin JRE is `GPL-2.0` with the Classpath exception | pass via the allowlist |
| `nodejs24` | `libc6`; GCC runtime | pass via the allowlist |
| `python3` (not used) | `libreadline8t64` (GPL-3+, no exception); `libdb5.3t64` (Sleepycat and GPL-3 terms); and others | fail |

## 17. Decisions (owner, in session, 2026-12-02)

| # | The proposal as agreed | Owner's answer | Applied |
|---|---|---|---|
| 1 | The base images' runtime libraries are allowed; enforce through the SBOM | "allow libraries... that's why we need to enforce at the SBOM like described" | §10.9 |
| 2 | Package D binaries by crane layering (i) | "yes" | §4 |
| 3 | Refuse rules_docker with a migration message | "yes refuse with migration" | §3 B |
| 4 | Compose-like: one or several targets; none selected = all | "just like docker-compose with multiple services, the build will be asked to be generated for 1 service or multiple" | §9 (discovery is the default, RB3) |
| 5 | Node uses rules_js's hermetic (JS) launcher, experimental, on distroless/nodejs24, or the repo's `js_image_layer`; never a bash base | "yes" | §3 D |
| 6 | Add the C/C++, Rust and Node examples now | "now as we are documenting vionix github-platform capability and we will be ready for customers in the future so add it now" | §15 |
| 7 | No platform-managed remote cache or RBE; a repo's own settings allowed if they need nothing from the platform | "not at this version, allow it if it independent from the github-platform itself" | §10.3 |
| 8 | Do not support WORKSPACE on Bazel 9 or later | "yes" | §10.2 |
| 9 | Unstamped by default; attestations do not need stamping | "if this is related to our build attestations, maybe that should... if not ok" | §10.7 |
| 10 | One base-digest table, bumped by upstream-release-watch PRs | "sure" | §10.12 |
| B1 | One push-by-digest contract (PR 85 `IMAGES`) | "sure" | §5 |
| B2 | Split untrusted build and trusted push, as an example | "ok just as example" | §6 |
| B3 | Per-target outputs and aggregation | "yes" | §9.2, §9.3 |
| B4 | A byte-level spec for the layer writer, explained through what we learned | "yes take the learnings to be explained" | §7 |
| **L-a** | libc6 and the GCC runtime-exception libraries are allowed through a short, reviewed allowlist of known base-image packages | "yes good" | §10.9 rule 1, `allowlist.json` |
| **L-b** | Unknown licences are reported and never fail | "dont fail on unknown licenses as we cannot control everything" | §10.9 rule 5 |
| **L-c** | Sleepycat (`libdb5.3`) is allowed for images that run on our servers and is a red flag for images shipped to customers; LGPL-3 is allowed when dynamically linked; Classpath and LLVM exceptions are not GPL-3 exceptions | "if it is running in our server for this one we can keep... as we are not distributing we are fine... Add this addendum to our GPL-3 rules" | §10.9 rules 3-4, `distribution`; the addendum in https://github.com/planeodev/planeo-infra/pull/752 |
| **L-d** | The licence check is a shared github-platform action run as a PR check, not a pre-push gate | "when before it is pushed is impossible... it needs to run in PRs with a PR check... create a shared action under github-platform that checks for licenses" | §10.9, §13 step 4 |

**Follow-ups, no decision needed:**
- bake's default in `docker-multiarch-cicd.yaml`;
- the Vionix Level 1 extension and adoption-PR issues;
- the aspect (iii);
- rules_img;
- canonical platform labels;
- the glibc-version check;
- the B2 hardening list;
- `--registry` / `--downloader_config`.

## 18. Review response

The round-1 report is `egm-review-github-platform-pr86-bazel-coverage.md`, answered in rev. 2. The round-2 report (`…-round2.md`, at `13370bd`) is answered here.

| Round 2 | Status | Where |
|---|---|---|
| RB1 push/gates/tags/attest order; annotations | **Fixed** | §5.2: the split `push.ts`, `registry.ts` index PUT by digest with annotations, provenance moved after the SBOM, tag last; nix digest change in §11 |
| RB2 event jobs, YAML `needs`, outputs | **Fixed** | §9.3 job table; §9.2: all 8 scalars, `fail-fast`, `always()`, the mode F job, slsa and release placement |
| RB3 discovery never runs | **Fixed** | §9.1: `bazel-image-target` default `""`; compatibility only by setting it; impact in §11 |
| RB4 the gate refuses every base | **Fixed** | §10.9: allowlist (L-a), unknown never fails (L-b), tested on the real cc SBOM and four more bases |
| RM1 trusted job trusts untrusted output | **Fixed** | §5.3, §6 |
| RM2 writer vs §7.4; spec gaps | **Fixed** | dangling in-tree link → error, DAG allowed, cycle = ancestor, collisions both orders, sort key, pax details, API, "the vectors are the contract" |
| RM3 PT_INTERP, EI_CLASS, fat Mach-O, JNI | **Fixed** | §7.6 and the interp vectors; the JNI claim dropped (§10.5) |
| RM4 runfiles flags; `--vectors` overwrite; recorded vectors | **Fixed** | §6 flags; `--write-vectors`; where the recorded vectors run (§7) |
| RM5 licence policy consistency | **Fixed** | the owner's L-a..L-d; exceptions paired with GPL-3; the limitation and the build-tool boundary stated; a PR check, not a gate (L-d) |
| RM6 cache key, cost, retention | **Fixed** | §9.2 |
| RM7 names, pr-delete, per-leg config, marker | **Fixed** | §9.1 name formation; shared D config; §9.2 pr-delete and marker |
| RM8 `bazel-targets` validation, mixed repos | **Fixed** | §9.1, §8 |
| RM9 lockless repos | **Fixed** | §10.13 |
| RM10 E auto-detection | **Fixed** | E is explicit only; §10.8 |
| RM11 decision 7 narrowed, extra input | **Fixed** | §10.3: option (a), with no input |
| RM12 app-package gate on D | **Fixed** | §10.9: Syft run per example; per-kind defaults; every platform |
| RM13 discovery drops deployables | **Fixed** | §8: excludes tools only |
| RM14 platform labels | **Fixed** | §10.4 phase 1 |
| RM15 `config.ts`, acceptance lines, Linux | **Fixed** | `oci_config.py` and its vectors; §13 acceptance; a Linux-host build (§15) |
| RM16 examples | **Fixed** | rustc constraint in §3 D; Linux proof; the other-PR examples marked planned; README proofs on the CI path |
| RM17 base table | **Fixed** | §10.12 |
| RM18 §17 wording, "preflight", step 9 | **Fixed** | §17 rows restated as proposals; §8 "preflight (step 0)"; step 9 removed from §13 |
| Nits | **Fixed where cheap** | the `tools.ts` pins (§2); the "empty" concurrency claim is gone; the index/child media types (§7.9); cosign and attestations also write (§5); setuid, DEST, `onerror`, `.partial`, the `§4.4` citation and the `../../../` text (`oci_layer.py`); the glossary; the snippets drop `builder`/`context`; the speculative inputs are trimmed (§12.1). The cc `DT_NEEDED` difference is because the design lists three libraries plus the interpreter. |

## 19. Revision log

| Rev. | Date | Change |
|---|---|---|
| 1 | 2026-12-02 | Taxonomy, strategies, minimum config, six examples; the layer writer moved to `proof/` |
| 2 | 2026-12-02 | Owner decisions 1-10 and B1-B4; round-1 review; cc, Rust and Node examples |
| 3 | 2026-12-02 | Round-2 review and the owner's licence answers L-a..L-d. Split `push.ts` with a TS-built index; the full job graph and the 8 outputs; discovery as the default; the licence check as the shared PR-check action `actions/licenses/check`, with its allowlist, fixtures and expected results; the writer with EI_CLASS, PT_INTERP base family, the DAG walk and collisions; `oci_config.py` with config vectors; `bases.json`; README proofs on the CI path; a Linux-host build |
| 3.1 | 2026-12-02 | The targeted check of rev. 3 (`pr86-rev3-targeted-check.md`, no Blockers): a `count != '0'` guard on the three trusted event jobs; a fixed one-leg `legs` fallback when `discover` is skipped for nix and bazel-nix; the §5.3 user and distroless-base checks scoped to mode D |
