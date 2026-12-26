import { test } from "node:test";
import assert from "node:assert/strict";
import { argsWarning, decide, hostsOf, pingAll, summaryMarkdown, type Given } from "./decide.ts";

const g = (over: Partial<Given>): Given => ({ mode: "auto", clientId: false, federatedClientId: false, secret: false, audience: false, event: "push", ...over });
const ok = (d: ReturnType<typeof decide>) => { assert.ok(!("error" in d), JSON.stringify(d)); return d as { mode: string; reason: string }; };
const err = (d: ReturnType<typeof decide>) => { assert.ok("error" in d, JSON.stringify(d)); return (d as { error: string }).error; };

test("auto: a push with a client id + audience → federated (no secret needed)", () => {
  assert.equal(ok(decide(g({ clientId: true, audience: true }))).mode, "federated");
  assert.equal(ok(decide(g({ federatedClientId: true, audience: true }))).mode, "federated");
});

test("auto: federated is preferred on a push even when the OAuth secret is also given", () => {
  assert.equal(ok(decide(g({ clientId: true, federatedClientId: true, secret: true, audience: true }))).mode, "federated");
});

test("auto: a pull_request run falls back to OAuth, and says why", () => {
  for (const event of ["pull_request", "pull_request_target"]) {
    const d = ok(decide(g({ event, clientId: true, federatedClientId: true, secret: true, audience: true })));
    assert.equal(d.mode, "oauth");
    assert.match(d.reason, /cannot use the federated identity/);
  }
});

test("auto: OAuth when there is no audience", () => {
  const d = ok(decide(g({ clientId: true, secret: true })));
  assert.equal(d.mode, "oauth");
  assert.match(d.reason, /no federated audience/);
});

test("auto: nothing usable → an error naming what is missing", () => {
  assert.match(err(decide(g({}))), /missing: OAuth: oauth-client-id \+ oauth-secret; federated: federated-client-id \(or oauth-client-id\) \+ audience/);
  assert.match(err(decide(g({ event: "pull_request", clientId: true, audience: true }))), /pull_request run cannot use the federated identity.*missing oauth-secret/);
  assert.match(err(decide(g({ secret: true }))), /OAuth: oauth-client-id/);
});

test("explicit modes", () => {
  assert.equal(ok(decide(g({ mode: "oauth", clientId: true, secret: true, audience: true }))).mode, "oauth");
  assert.match(err(decide(g({ mode: "oauth", clientId: true }))), /mode oauth needs oauth-secret/);
  assert.equal(ok(decide(g({ mode: "federated", clientId: true, audience: true }))).mode, "federated");
  assert.match(err(decide(g({ mode: "federated", clientId: true }))), /needs audience/);
  assert.match(err(decide(g({ mode: "federated", event: "pull_request", clientId: true, audience: true }))), /admits refs\/heads\/\* only/);
  assert.match(err(decide(g({ mode: "magic" }))), /mode must be auto, oauth or federated/);
});

test("--accept-routes in args is flagged; other args are not", () => {
  assert.match(argsWarning("--accept-routes"), /already adds it/);
  assert.match(argsWarning("--hostname x --accept-routes=true"), /already adds it/);
  assert.equal(argsWarning("--accept-dns=false"), "");
  assert.equal(argsWarning(""), "");
});

test("hostsOf splits commas and whitespace", () => {
  assert.deepEqual(hostsOf("a, b\nc  d,"), ["a", "b", "c", "d"]);
  assert.deepEqual(hostsOf(""), []);
});

test("pingAll retries until a host answers, and gives up after the attempts", async () => {
  const calls: string[] = [];
  let n = 0;
  const exec = { getExecOutput: async (_c: string, a: string[]) => { calls.push(a.at(-1)!); n++; return { exitCode: a.at(-1) === "up" && n >= 2 ? 0 : 1, stdout: "", stderr: "" }; } };
  const r = await pingAll(exec, ["up", "down"], 3, 0, async () => {});
  assert.deepEqual(r, [{ host: "up", ok: true, attempts: 2 }, { host: "down", ok: false, attempts: 3 }]);
  assert.deepEqual(calls, ["up", "up", "down", "down", "down"]);
});

test("summary: mode, why, tags, pings; an error is the outcome", () => {
  const md = summaryMarkdown({ mode: "oauth", reason: "r", error: "", tags: "tag:ci,tag:x", outcome: "success", pings: [{ host: "h", ok: true, attempts: 1 }], hostname: "gh-runner" });
  assert.match(md, /✅ joined/);
  assert.match(md, /🔐 OAuth client/);
  assert.match(md, /`tag:ci`, `tag:x`/);
  assert.match(md, /Ping `h` \| ✅/);
  assert.match(summaryMarkdown({ mode: "", reason: "", error: "cannot join", tags: "", outcome: "", pings: [] }), /❌ not joined — cannot join/);
});
