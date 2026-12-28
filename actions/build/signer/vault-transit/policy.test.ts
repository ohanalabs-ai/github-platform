// node --test actions/build/signer/vault-transit/policy.test.ts — pure, no I/O.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cosignMajor, decide, parseRefs, refMatches, signFlags, tlogLink, verifyFlags, type DecideInput } from "./policy.ts";

const OK: DecideInput = { event: "push", ref: "refs/heads/main", repoVisibility: "public", tlog: "none", signingRefs: "main,develop", mode: "cosign" };
const reason = (i: DecideInput) => { const d = decide(i); return d.ok ? "" : d.reason; };

test("the happy paths: push and workflow_dispatch on main/develop", () => {
  assert.deepEqual(decide(OK), { ok: true });
  assert.deepEqual(decide({ ...OK, event: "workflow_dispatch", ref: "refs/heads/develop" }), { ok: true });
  assert.deepEqual(decide({ ...OK, tlog: "public" }), { ok: true });
  assert.deepEqual(decide({ ...OK, repoVisibility: "private", tlog: "private", rekorUrl: "https://rekor.internal.example" }), { ok: true });
  assert.deepEqual(decide({ ...OK, signingRefs: "" }), { ok: true }, "empty signing-refs = the default main,develop");
});

test("Review Focus 2 — tlog: public on a private or internal repository is refused (pre-Vault check: no key facts needed)", () => {
  for (const v of ["private", "internal", "", "PRIVATE"]) {
    const d = decide({ ...OK, tlog: "public", repoVisibility: v });
    assert.equal(d.ok, false, `visibility ${JSON.stringify(v)}`);
    assert.match(reason({ ...OK, tlog: "public", repoVisibility: v }), /tlog: public is refused/);
  }
  assert.equal(decide({ ...OK, tlog: "public", repoVisibility: "Public" }).ok, true);
});

test("pull_request and pull_request_target never sign; neither do other events", () => {
  assert.match(reason({ ...OK, event: "pull_request" }), /pull_request events never sign/);
  assert.match(reason({ ...OK, event: "pull_request_target" }), /pull_request_target events never sign/);
  for (const e of ["schedule", "workflow_run", "issue_comment", "merge_group", ""]) assert.match(reason({ ...OK, event: e }), /does not sign/);
});

test("refs outside signing-refs are refused; bare names are branches; trailing * is a prefix", () => {
  assert.match(reason({ ...OK, ref: "refs/heads/feature/x" }), /not a signing ref \(refs\/heads\/main, refs\/heads\/develop\)/);
  assert.match(reason({ ...OK, ref: "refs/tags/v1.0.0" }), /not a signing ref/);
  assert.match(reason({ ...OK, ref: "refs/heads/mainline" }), /not a signing ref/, "exact match, not a prefix");
  assert.equal(decide({ ...OK, ref: "refs/tags/v1.0.0", signingRefs: "main\nrefs/tags/v*" }).ok, true);
  assert.deepEqual(parseRefs(" main , refs/tags/v*\n\ndevelop"), ["refs/heads/main", "refs/tags/v*", "refs/heads/develop"]);
  assert.equal(refMatches("refs/heads/main", ["refs/heads/main"]), true);
  assert.equal(refMatches("", ["refs/heads/main"]), false);
});

test("an exportable or plaintext-backup key is refused; a non-signing key type is refused", () => {
  const key = { exportable: false, allowPlaintextBackup: false, type: "ecdsa-p256" };
  assert.deepEqual(decide({ ...OK, key }), { ok: true });
  assert.match(reason({ ...OK, key: { ...key, exportable: true } }), /exportable=true .* can leave Vault/);
  assert.match(reason({ ...OK, key: { ...key, allowPlaintextBackup: true } }), /allow_plaintext_backup=true .* can leave Vault/);
  assert.match(reason({ ...OK, key: { ...key, type: "aes256-gcm96" } }), /cannot sign/);
  assert.deepEqual(decide({ ...OK, key: { exportable: false, allowPlaintextBackup: false } }), { ok: true }, "type unknown → not checked");
});

test("event and ref refusals come first, so a PR never reaches the key or tlog checks", () => {
  assert.match(reason({ ...OK, event: "pull_request", tlog: "public", repoVisibility: "private", key: { exportable: true, allowPlaintextBackup: true } }), /pull_request/);
});

test("tlog values, rekor-url pairing, digest mode has no tlog", () => {
  assert.match(reason({ ...OK, tlog: "rekor" }), /tlog must be one of none \| public \| private/);
  assert.match(reason({ ...OK, tlog: "private" }), /needs rekor-url/);
  assert.match(reason({ ...OK, tlog: "private", rekorUrl: "http://rekor.internal" }), /https/);
  assert.match(reason({ ...OK, tlog: "private", rekorUrl: "https://rekor.internal/?x=1" }), /https/);
  assert.match(reason({ ...OK, tlog: "none", rekorUrl: "https://rekor.internal" }), /only used with tlog: private/);
  assert.match(reason({ ...OK, tlog: "public", rekorUrl: "https://rekor.sigstore.dev" }), /only used with tlog: private/);
  assert.match(reason({ ...OK, mode: "digest", tlog: "public" }), /digest mode writes no transparency log/);
  assert.equal(decide({ ...OK, mode: "digest" }).ok, true);
  assert.match(reason({ ...OK, mode: "sign-everything" }), /mode must be one of/);
});

test("cosign flags per tlog: none → --tlog-upload=false (= docker/attest on v3); public → default Rekor; private → --rekor-url", () => {
  assert.deepEqual(signFlags({ major: 3, tlog: "none" }), ["--yes", "--use-signing-config=false", "--tlog-upload=false", "--new-bundle-format=false"]);
  assert.deepEqual(signFlags({ major: 3, tlog: "public" }), ["--yes", "--use-signing-config=false", "--new-bundle-format=false"]);
  assert.deepEqual(signFlags({ major: 3, tlog: "private", rekorUrl: "https://r" }), ["--yes", "--use-signing-config=false", "--rekor-url", "https://r", "--new-bundle-format=false"]);
  assert.deepEqual(signFlags({ major: 2, tlog: "none" }), ["--yes", "--tlog-upload=false"]);
  assert.deepEqual(verifyFlags({ major: 3, tlog: "none" }), ["--insecure-ignore-tlog=true", "--new-bundle-format=false"]);
  assert.deepEqual(verifyFlags({ major: 3, tlog: "public" }), ["--new-bundle-format=false"]);
  assert.deepEqual(verifyFlags({ major: 3, tlog: "private", rekorUrl: "https://r" }), ["--rekor-url", "https://r", "--new-bundle-format=false"]);
  assert.deepEqual(verifyFlags({ major: 2, tlog: "none" }), ["--insecure-ignore-tlog=true"]);
  for (const t of ["public", "private"] as const) assert.ok(!signFlags({ major: 3, tlog: t, rekorUrl: "https://r" }).includes("--tlog-upload=false"));
});

test("cosignMajor and tlogLink", () => {
  assert.equal(cosignMajor('{"gitVersion":"v3.0.6"}'), 3);
  assert.equal(cosignMajor("garbage"), 0);
  assert.equal(tlogLink("public", "123"), "https://search.sigstore.dev/?logIndex=123");
  assert.equal(tlogLink("private", "7", "https://rekor.internal/"), "https://rekor.internal/api/v1/log/entries?logIndex=7");
  assert.equal(tlogLink("none", "7"), "");
  assert.equal(tlogLink("public", ""), "");
});
