import { test } from "node:test";
import assert from "node:assert/strict";
import { akEnv, parseArgs } from "./run.ts";
import { PINS, DEFAULT_VERSION, assetUrl, runnerArch } from "./install.ts";

test("run: args are a JSON array of strings; the env never prompts and carries url + token", () => {
  assert.deepEqual(parseArgs('["admin","config","plan","d.json"]'), ["admin", "config", "plan", "d.json"]);
  assert.throws(() => parseArgs("admin config plan"), /JSON array/);
  assert.throws(() => parseArgs("[]"), /non-empty/);
  assert.throws(() => parseArgs("[1]"), /strings/);
  const env = akEnv({ PATH: "/bin", INPUT_TOKEN: "leak" }, "https://k.example", "t0k", "json");
  assert.equal(env.AK_NO_INPUT, "1");
  assert.equal(env.AK_INSTANCE, "https://k.example");
  assert.equal(env.AK_TOKEN, "t0k");
  assert.equal(env.AK_FORMAT, "json");
  assert.equal(env.INPUT_TOKEN, undefined, "the action's raw inputs are not forwarded");
});

test("install: the default version is pinned for both runner arches", () => {
  assert.match(PINS[DEFAULT_VERSION].amd64, /^[0-9a-f]{64}$/);
  assert.match(PINS[DEFAULT_VERSION].arm64, /^[0-9a-f]{64}$/);
  assert.equal(assetUrl("1.12.0", "amd64"), "https://github.com/artifact-keeper/artifact-keeper-cli/releases/download/v1.12.0/ak-linux-amd64");
  assert.equal(runnerArch("x64"), "amd64");
  assert.equal(runnerArch("ia32"), "");
});
