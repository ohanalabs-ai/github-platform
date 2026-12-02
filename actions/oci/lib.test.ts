// node --test actions/oci/*.test.ts (Node 24 strips the types natively)
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  builderProblem, commentMarker, configPlatform, dockerhubRepo, imageBase, indexPlatforms, isPrerelease, layoutRoot,
  metaCommentBody, packageUrl, parsePlatforms, platformDiff, prTags, refSlug, refTags, releaseTags, slsaPredicate, withSlsaSection,
} from "./lib.ts";
import { bazelVersionFrom, runnerArch, sha256, BAZEL_SHA256, DEFAULT_BAZEL } from "./tools.ts";
import { bazelFlags, blobPath, layoutPathFrom } from "./build.ts";
import { oneRepository, splitRef } from "./push.ts";
import { prPackageName } from "./delete.ts";
import { missingInputs, pickBuild } from "./slsa.ts";

const D = "sha256:" + "a".repeat(64);

test("builder: bazel and nix run; bazel-nix is refused with a clear message; unknown is rejected", () => {
  assert.equal(builderProblem("bazel"), null);
  assert.equal(builderProblem("nix"), null);
  assert.match(builderProblem("bazel-nix") || "", /not implemented yet.*Use builder: bazel or nix/);
  assert.match(builderProblem("bazel-nix") || "", /not implemented yet/);
  assert.match(builderProblem("docker") || "", /not one of bazel \| nix \| bazel-nix/);
  assert.match(builderProblem("") || "", /not one of/);
});

test("image base: lower case, optional suffix without stray slashes (= docker-multiarch-cicd.yaml)", () => {
  assert.equal(imageBase("ghcr.io", "PlaneoDev/Bazel-Example", ""), "ghcr.io/planeodev/bazel-example");
  assert.equal(imageBase("ghcr.io", "planeodev/x", "/Bazel/"), "ghcr.io/planeodev/x/bazel");
  assert.equal(imageBase("", "o/r", "a/b"), "ghcr.io/o/r/a/b");
});

test("PR tags: merge sha, its 7-char prefix and head-<sha> under <base>/pr/<N>", () => {
  const m = "1234567890abcdef1234567890abcdef12345678";
  const h = "fedcba0987654321fedcba0987654321fedcba09";
  const { prBase, tags } = prTags("ghcr.io/o/r/bazel", 3, m, h);
  assert.equal(prBase, "ghcr.io/o/r/bazel/pr/3");
  assert.deepEqual(tags, [`${prBase}:${m}`, `${prBase}:1234567`, `${prBase}:head-${h}`]);
});

test("ref tags: <slug>-<sha7> plus the full sha; slashes in branch names are slugged", () => {
  assert.equal(refSlug("vionix/base-0.9.11"), "vionix-base-0.9.11");
  const sha = "abcdef0123456789abcdef0123456789abcdef01";
  assert.deepEqual(refTags("b", "main", sha), { imageTag: "b:main-abcdef0", tags: ["b:main-abcdef0", `b:${sha}`] });
});

test("release tags: tag + sha, latest only for a stable semver tag when asked", () => {
  assert.deepEqual(releaseTags("b", "v1.2.3", "s", true), ["b:v1.2.3", "b:s", "b:latest"]);
  assert.deepEqual(releaseTags("b", "v1.2.3-rc1", "s", true), ["b:v1.2.3-rc1", "b:s"]);
  assert.deepEqual(releaseTags("b", "1.2.3", "s", false), ["b:1.2.3", "b:s"]);
});

test("docker hub repo joins the suffix with dashes; prerelease detection", () => {
  assert.equal(dockerhubRepo("O/R", "a/b"), "o/r-a-b");
  assert.equal(dockerhubRepo("o/r", ""), "o/r");
  assert.ok(isPrerelease("v1.0.0-rc.1"));
  assert.ok(!isPrerelease("v1.0.0"));
});

test("platforms csv", () => {
  assert.deepEqual(parsePlatforms(" linux/amd64, linux/arm64 ,"), ["linux/amd64", "linux/arm64"]);
  assert.deepEqual(platformDiff(["linux/amd64", "linux/arm64"], ["linux/amd64"]), { missing: ["linux/arm64"], extra: [] });
  assert.deepEqual(platformDiff(["linux/amd64"], ["linux/amd64", "linux/arm64"]), { missing: [], extra: ["linux/arm64"] });
  // a distroless base's arm64 is linux/arm64/v8: the same platform as a requested linux/arm64
  assert.deepEqual(platformDiff(["linux/amd64", "linux/arm64"], ["linux/amd64", "linux/arm64/v8"]), { missing: [], extra: [] });
  assert.deepEqual(platformDiff(["linux/arm/v7"], ["linux/arm/v6"]), { missing: ["linux/arm/v7"], extra: ["linux/arm/v6"] });
});

test("layout root: exactly one sha256 manifest", () => {
  assert.equal(layoutRoot(JSON.stringify({ manifests: [{ mediaType: "application/vnd.oci.image.index.v1+json", digest: D }] })).digest, D);
  assert.throws(() => layoutRoot(JSON.stringify({ manifests: [] })), /lists 0 manifests/);
  assert.throws(() => layoutRoot(JSON.stringify({ manifests: [{ digest: D }, { digest: D }] })), /lists 2 manifests/);
  assert.throws(() => layoutRoot(JSON.stringify({ manifests: [{ digest: "sha256:nothex" }] })), /not a sha256 digest/);
  assert.throws(() => layoutRoot("{"), /not JSON/);
});

test("platforms of an index (attestation entries skipped) and of a single image config", () => {
  const idx = { manifests: [
    { digest: D, platform: { os: "linux", architecture: "amd64" } },
    { digest: D, platform: { os: "linux", architecture: "arm64", variant: "v8" } },
    { digest: D, platform: { os: "unknown", architecture: "unknown" } },
  ] };
  assert.deepEqual(indexPlatforms(JSON.stringify(idx)), ["linux/amd64", "linux/arm64/v8"]);
  assert.equal(configPlatform(JSON.stringify({ os: "linux", architecture: "arm64" })), "linux/arm64");
});

test("slsa predicate has the docker workflow's shape", () => {
  const p = slsaPredicate({ serverUrl: "https://github.com", repository: "o/r", ref: "refs/heads/main", sha: "s", workflowRef: "o/p/.github/workflows/w.yaml@refs/heads/main",
    runId: "1", runAttempt: "2", eventName: "push", startedOn: "2026-12-01T00:00:00Z", buildType: "https://github.com/x" }) as any;
  assert.equal(p.runDetails.builder.id, "https://github.com/o/p/.github/workflows/w.yaml@refs/heads/main");
  assert.equal(p.buildDefinition.resolvedDependencies[0].uri, "git+https://github.com/o/r@refs/heads/main");
  assert.equal(p.runDetails.metadata.invocationId, "https://github.com/o/r/actions/runs/1/attempts/2");
});

test("comment marker per image, package URL, body", () => {
  assert.equal(commentMarker(""), "<!-- oci-meta -->");
  assert.equal(commentMarker("/Bazel"), "<!-- oci-meta: bazel -->");
  assert.equal(packageUrl("ghcr.io/planeodev/repo/bazel/pr/3"), "https://github.com/orgs/planeodev/packages/container/package/repo%2Fbazel%2Fpr%2F3");
  assert.equal(packageUrl("docker.io/x/y"), "docker.io/x/y");
  const body = metaCommentBody({ marker: "<!-- m -->", heading: "h", image: "ghcr.io/o/r", digest: D, tags: ["a", "b"], builder: "bazel", target: "//:image", platforms: ["linux/amd64"] });
  assert.ok(body.startsWith("<!-- m -->\n## OCI image metadata — `h`"));
  assert.match(body, /\| Builder \| `bazel` \(`\/\/:image`\) \|/);
  assert.match(body, /```\na\nb\n```/);
});

test("release SLSA section is inserted once and then replaced", () => {
  const once = withSlsaSection("notes", "v1");
  assert.equal(once, "notes\n\n<!-- slsa-report:start -->\nv1\n<!-- slsa-report:end -->");
  assert.equal(withSlsaSection(once, "v2"), "notes\n\n<!-- slsa-report:start -->\nv2\n<!-- slsa-report:end -->");
});

test("tools: runner arch, exact .bazelversion only, pinned checksums well-formed", () => {
  assert.equal(runnerArch("x64"), "amd64");
  assert.equal(runnerArch("arm64"), "arm64");
  assert.throws(() => runnerArch("ia32"), /unsupported/);
  assert.deepEqual(bazelVersionFrom("7.7.3\n"), { version: "7.7.3", source: ".bazelversion" });
  assert.equal(bazelVersionFrom("# pinned\n9.3.3rc1\n").version, "9.3.3rc1");
  assert.equal(bazelVersionFrom(null).version, DEFAULT_BAZEL);
  assert.throws(() => bazelVersionFrom("latest"), /exact Bazel release/);
  assert.throws(() => bazelVersionFrom("7.x"), /exact Bazel release/);
  for (const v of Object.values(BAZEL_SHA256)) for (const s of Object.values(v)) assert.match(s, /^[0-9a-f]{64}$/);
  assert.equal(sha256(Buffer.from("")), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
});

test("build: flags, cquery output, blob path", () => {
  const f = bazelFlags("/c", true, "--config=ci\n\n --jobs=4 ");
  assert.deepEqual(f.slice(0, 3), ["--disk_cache=/c/disk", "--repository_cache=/c/repo", "--lockfile_mode=error"]);
  assert.deepEqual(f.slice(-2), ["--config=ci", "--jobs=4"]);
  assert.ok(!bazelFlags("/c", false, "").includes("--lockfile_mode=error"));
  assert.equal(layoutPathFrom("bazel-out/k8-fastbuild/bin/image\n", "//:image"), "bazel-out/k8-fastbuild/bin/image");
  assert.throws(() => layoutPathFrom("a\nb\n", "//:x"), /outputs 2 files/);
  assert.throws(() => layoutPathFrom("", "//:x"), /outputs 0 files/);
  assert.equal(blobPath("/l", D), `/l/blobs/sha256/${"a".repeat(64)}`);
});

test("push: refs split at the tag colon (registry ports survive); one repository", () => {
  assert.deepEqual(splitRef("ghcr.io/o/r/pr/3:abc"), { repo: "ghcr.io/o/r/pr/3", tag: "abc" });
  assert.deepEqual(splitRef("localhost:5000/r:t"), { repo: "localhost:5000/r", tag: "t" });
  assert.throws(() => splitRef("localhost:5000/r"), /no tag/);
  assert.equal(oneRepository(["a/b:1", "a/b:2"]), "a/b");
  assert.throws(() => oneRepository(["a/b:1", "a/c:2"]), /2 repositories/);
});

test("pr-delete package name = vars.ts PR base without the registry", () => {
  assert.equal(prPackageName("Bazel-Example", "/bazel/", 3), "bazel-example/bazel/pr/3");
  assert.equal(prPackageName("r", "", 7), "r/pr/7");
});

test("slsa: release wins over ref; missing inputs are named", () => {
  const ok = { result: "success", subject: "s", imageBase: "b", digest: "d", refName: "main", title: "" };
  const skipped = { ...ok, result: "skipped" };
  assert.equal(pickBuild(ok, skipped).buildType, "ref");
  assert.equal(pickBuild(skipped, ok).buildType, "release");
  assert.throws(() => pickBuild(skipped, skipped), /no successful build/);
  assert.deepEqual(missingInputs({ ...ok, digest: "", refName: "" }), ["digest", "refName"]);
});
