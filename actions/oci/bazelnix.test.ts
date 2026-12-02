// node --test actions/oci/bazelnix.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { legClaim, scrubbedEnv } from "./bazelnix.ts";
import { claimProblems } from "./build.ts";

const D = "sha256:" + "b".repeat(64);

test("Bazel sees the allowlisted environment only (no tokens)", () => {
  const env = scrubbedEnv({ PATH: "/bin", HOME: "/h", GITHUB_TOKEN: "x", ACTIONS_RUNTIME_TOKEN: "y", ACTIONS_ID_TOKEN_REQUEST_URL: "z",
    BAZELISK_VERIFY_SHA256: "s", USE_BAZEL_VERSION: "7.7.3", NIX_SSL_CERT_FILE: "/etc/ssl/c", LANG: "C.UTF-8", AWS_SECRET_ACCESS_KEY: "k" });
  assert.deepEqual(Object.keys(env).sort(), ["BAZELISK_VERIFY_SHA256", "HOME", "LANG", "NIX_SSL_CERT_FILE", "PATH", "USE_BAZEL_VERSION"]);
});

test("a leg claims one relative layout; the trusted job's checks accept it", () => {
  const c = legClaim("arm64", "linux/arm64", D);
  assert.deepEqual(c, { mode: "bazel-nix", images: [{ layout: "arm64", platform: "linux/arm64", digest: D }] });
  assert.deepEqual(claimProblems(c.images), []);
});

test("§5.3: absolute or .. paths, bad digests, duplicate platforms and ambiguous claims are refused", () => {
  assert.match(claimProblems([{ layout: "/abs", platform: "linux/amd64", digest: D }]).join(), /relative/);
  assert.match(claimProblems([{ layout: "a/../../x", platform: "linux/amd64", digest: D }]).join(), /relative/);
  assert.match(claimProblems([{ layout: "a", platform: "linux/amd64", digest: "sha256:abc" }]).join(), /not sha256/);
  assert.match(claimProblems([{ layout: "a", platform: "linux/arm64", digest: D }, { layout: "b", platform: "linux/arm64/v8", digest: D }]).join(), /two claims/);
  assert.match(claimProblems([{ layout: "a", archive: "b", platform: "linux/amd64", digest: D }]).join(), /exactly one/);
  assert.match(claimProblems([{ platform: "linux/amd64", digest: D }]).join(), /exactly one/);
});
