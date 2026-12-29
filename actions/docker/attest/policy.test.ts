import { test } from "node:test";
import assert from "node:assert/strict";
import { admissionCue, decide, PR_REFS_REGEX, RELEASE_REFS_REGEX, refsRegexFor, type SignInputs } from "./policy.ts";

const base: SignInputs = {
  eventName: "push", ref: "refs/heads/main", signingRefs: "refs/heads/main,refs/heads/develop",
  vaultUrl: "https://vault.example", vaultRole: "gha-planeodev-image-signer", transitKey: "planeodev-ci-images",
};
const pr: SignInputs = {
  ...base, eventName: "pull_request", ref: "refs/pull/7/merge",
  vaultRole: "gha-planeodev-pr-image-signer", transitKey: "planeodev-pr-images",
  signPullRequests: true, repository: "planeodev/voting", headRepository: "planeodev/voting",
};

test("release: push on a signing ref signs; another ref does not", () => {
  assert.deepEqual(decide(base), { sign: true, scope: "release", reason: "push on refs/heads/main" });
  const d = decide({ ...base, ref: "refs/heads/feature/x" });
  assert.equal(d.sign, false);
  assert.match(d.reason, /not a signing ref/);
});

test("pull_request: off by default — the client's switch decides", () => {
  const d = decide({ ...pr, signPullRequests: undefined });
  assert.equal(d.sign, false);
  assert.equal(d.scope, "pull-request");
  assert.match(d.reason, /sign-pull-requests is off/);
});

test("pull_request: a same-repo PR with the switch signs with the PR key", () => {
  const d = decide(pr);
  assert.equal(d.sign, true);
  assert.equal(d.scope, "pull-request");
  assert.match(d.reason, /planeodev-pr-images/);
  assert.equal(decide({ ...pr, headRepository: "PlaneoDev/Voting" }).sign, true); // owner/name are case-insensitive
  // the consolidated default: ONE role + key for planeodev and ohanalabs-ai
  assert.equal(decide({ ...pr, vaultRole: "gha-pr-image-signer", transitKey: "github-pr-images", repository: "ohanalabs-ai/x", headRepository: "ohanalabs-ai/x" }).sign, true);
});

test("pull_request: a fork never signs, even with the switch", () => {
  const d = decide({ ...pr, headRepository: "attacker/voting" });
  assert.equal(d.sign, false);
  assert.match(d.reason, /only same-repo PRs/);
  assert.equal(decide({ ...pr, headRepository: "" }).sign, false);
});

test("pull_request: the release key is refused — admission's key never signs PR code", () => {
  assert.throws(() => decide({ ...pr, transitKey: "planeodev-ci-images" }), /pr-images key/);
  assert.throws(() => decide({ ...pr, transitKey: "planeodev-pr-images-x" }), /pr-images key/);
});

test("pull_request_target never signs, whatever the switch", () => {
  const d = decide({ ...pr, eventName: "pull_request_target", ref: "refs/heads/main" });
  assert.equal(d.sign, false);
  assert.match(d.reason, /pull_request_target never signs/);
});

test("missing configuration is an error, also for PRs", () => {
  assert.throws(() => decide({ ...pr, vaultRole: "" }));
});

test("a PR stamp is verified against refs/pull/<n>/merge — never the release (admission) ref rule", () => {
  assert.equal(refsRegexFor("pull_request"), PR_REFS_REGEX);
  assert.equal(refsRegexFor("push"), RELEASE_REFS_REGEX);
  assert.equal(refsRegexFor("workflow_dispatch"), RELEASE_REFS_REGEX);
  assert.match("refs/pull/7/merge", new RegExp(PR_REFS_REGEX));
  assert.doesNotMatch("refs/heads/main", new RegExp(PR_REFS_REGEX));
  assert.doesNotMatch("refs/pull/7/merge", new RegExp(RELEASE_REFS_REGEX));
  const cue = admissionCue({ org: "planeodev", signerWorkflow: "ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml", refsRegex: refsRegexFor("pull_request") });
  assert.ok(cue.includes("refs/pull/[0-9]+/merge"), cue);
  assert.ok(admissionCue({ org: "planeodev", signerWorkflow: "x/y/.github/workflows/z.yaml" }).includes("refs/heads/(main|develop)"));
});
