// 🔏 Attest an image digest with the org's Vault Transit key (cosign `hashivault://<key>`), no
// transparency log, then prove the round trip with the exported PUBLIC key — the same check the
// clusters' policy-controller makes. Run by .github/workflows/docker-image-attest.yaml.
//
// MODE=provenance  `cosign sign --recursive` + `cosign attest --type slsaprovenance1` (+ `spdxjson`).
//                  The predicate is built from the BUILD job's identity (BUILD_IDENTITY, the
//                  `build_identity` output of docker-multiarch-cicd.yaml: its OIDC claims, whose
//                  `job_workflow_ref` is the builder reusable). This job's own token must name the
//                  same repository, commit, ref and run (bindProblems) — the attest workflow is a
//                  different reusable, so its own job_workflow_ref is never the builder.id.
//                  Round trip: verify + verify-attestation --policy <the org's approved-build CUE>.
// MODE=vuln        `cosign attest --type vuln --predicate $VULN_PREDICATE` (a scan result — the
//                  security gate's stamp on an image we may not have built, INTEGRATE-31). Round
//                  trip: verify-attestation --type vuln with the public key.
//
// env: MODE, SUBJECT (<image>@sha256:…), BUILD_IDENTITY (provenance), VULN_PREDICATE (vuln),
//      TRANSIT_KEY, TRANSIT_PATH, VAULT_ADDR, VAULT_TOKEN (vault-action outputToken — never exported),
//      VAULT_CACERT (optional PEM path), SBOM_FILE (optional SPDX JSON), SIGNER_WORKFLOW,
//      OIDC_AUDIENCE, ORG, COSIGN_REPOSITORY (optional: store signatures/attestations elsewhere),
//      TLOG (none | public | private; default none = today's behaviour), REKOR_URL, REPO_VISIBILITY,
//      PUBLIC_KEY (optional pinned PEM: file path or commit-pinned https URL — a mismatch with the Vault key refuses BEFORE
//      signing, and the round trip verifies with it)
// The tlog rules, cosign flags and pinned-key loading are the vault-transit signer's (plan Task 1.5).
// outputs: signed, key-ref, public-key-b64, builder-id, provenance-file, sbom-attested
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { buildProvenance, claimsFrom, decodeJwtClaims } from "./provenance.ts";
import { bindProblems, decodeIdentity } from "./identity.ts";
import { admissionCue, cosignMajor, cosignVersionProblem, decide, decideTlog, isPullRequest, refsRegexFor, signFlags, verifyFlags, type Tlog } from "./policy.ts";
import { loadPublicKey, sameKey } from "../../build/signer/vault-transit/keys.ts";
import { tlogIndex } from "../../build/signer/vault-transit/policy.ts";
import type { Ctx } from "./types.ts";

function revokeSelf(addr: string, token: string, caFile: string): Promise<number> {
  return new Promise((resolve) => {
    const url = new URL("/v1/auth/token/revoke-self", addr);
    const opts = { method: "POST", headers: { "X-Vault-Token": token }, ...(caFile ? { ca: readFileSync(caFile) } : {}) };
    const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, opts, (res) => { res.resume(); resolve(res.statusCode || 0); });
    req.on("error", () => resolve(0));
    req.end();
  });
}

export default async function run({ core, exec }: Ctx): Promise<void> {
  const e = process.env;
  const mode = (e.MODE || "provenance").toLowerCase();
  const subject = e.SUBJECT || "";
  const key = e.TRANSIT_KEY || "";
  const token = e.VAULT_TOKEN || "";
  if (token) core.setSecret(token);
  try {
    // defence in depth: the SAME decision plan.ts made, re-taken here from the runner's own env
    const ev = e.GITHUB_EVENT_NAME || "";
    if (ev === "pull_request_target") throw new Error("refusing to sign on a pull_request_target event");
    if (isPullRequest(ev)) {
      const d = decide({
        eventName: ev, ref: e.GITHUB_REF || "", signingRefs: "", vaultUrl: e.VAULT_ADDR || "x", vaultRole: "x", transitKey: key,
        signPullRequests: (e.SIGN_PULL_REQUESTS || "").trim() === "true", repository: e.GITHUB_REPOSITORY || "", headRepository: e.HEAD_REPOSITORY || "",
      });
      if (!d.sign) throw new Error(`refusing to sign on a pull_request event: ${d.reason}`);
    }
    if (mode !== "provenance" && mode !== "vuln") throw new Error(`MODE must be provenance | vuln, got '${mode}'`);
    if (!/@sha256:[0-9a-f]{64}$/.test(subject)) throw new Error(`SUBJECT must be <image>@sha256:<digest>, got '${subject}'`);
    if (!key || !token || !e.VAULT_ADDR) throw new Error("TRANSIT_KEY, VAULT_ADDR and VAULT_TOKEN are required");

    const self = claimsFrom(decodeJwtClaims(await core.getIDToken(e.OIDC_AUDIENCE || undefined)));
    if (self.repository !== e.GITHUB_REPOSITORY || self.ref !== e.GITHUB_REF) {
      throw new Error(`OIDC claims (${self.repository} ${self.ref}) disagree with the run (${e.GITHUB_REPOSITORY} ${e.GITHUB_REF})`);
    }
    const signer = e.SIGNER_WORKFLOW || "";
    const tmp = e.RUNNER_TEMP || "/tmp";
    let predicateFile = "";
    let builder = "";
    if (mode === "provenance") {
      const build = decodeIdentity(e.BUILD_IDENTITY || "");
      const problems = bindProblems(build, self, signer);
      if (problems.length) throw new Error(`build identity not bound to this run: ${problems.join("; ")}`);
      const predicate = buildProvenance(build, { serverUrl: e.GITHUB_SERVER_URL || "https://github.com", finishedOn: new Date().toISOString() });
      predicateFile = join(tmp, "slsa-provenance.json");
      writeFileSync(predicateFile, JSON.stringify(predicate, null, 2));
      builder = (predicate.runDetails as { builder: { id: string } }).builder.id;
    } else {
      predicateFile = e.VULN_PREDICATE || "";
      if (!predicateFile || !existsSync(predicateFile)) throw new Error(`mode vuln needs VULN_PREDICATE (a scan result file), got '${predicateFile}'`);
    }

    const tlog = ((e.TLOG || "none").trim() || "none") as Tlog;
    const rekorUrl = (e.REKOR_URL || "").trim();
    const td = decideTlog({ tlog, repoVisibility: e.REPO_VISIBILITY || "", rekorUrl }); // defence in depth: plan.ts already refused
    if (!td.ok) throw new Error(`refused: ${td.reason}`);
    const major = cosignMajor((await exec.getExecOutput("cosign", ["version", "--json"], { silent: true, ignoreReturnCode: true })).stdout);
    const vp = cosignVersionProblem(major, tlog);
    if (vp) throw new Error(`refused: ${vp}`);
    const keyRef = `hashivault://${key}`;
    const env: Record<string, string> = { ...(e as Record<string, string>), TRANSIT_SECRET_ENGINE_PATH: e.TRANSIT_PATH || "transit" };
    if (e.VAULT_CACERT) env.VAULT_CACERT = e.VAULT_CACERT;
    const sf = signFlags(major, tlog, rekorUrl);
    const sbom = e.SBOM_FILE || "";

    // The Vault key's PUBLIC half, before anything is signed: a pinned key that is not it refuses here (no stray
    // signature), and the round trip below verifies with the pinned key.
    const pub = (await exec.getExecOutput("cosign", ["public-key", "--key", keyRef], { env, silent: true })).stdout.trim();
    if (!pub.includes("BEGIN PUBLIC KEY")) throw new Error(`cosign public-key returned no PEM for ${keyRef}`);
    const pinned = (e.PUBLIC_KEY || "").trim() ? await loadPublicKey((e.PUBLIC_KEY || "").trim()) : "";
    if (pinned && !sameKey(pinned, pub)) throw new Error(`the pinned public key does not match ${keyRef} — refusing to sign with a key the verifier will not accept`);

    let sbomAttested = false;
    let logIndex = "";
    core.info(`🔏 cosign v${major || "?"}: ${mode} attestation for ${subject} with ${keyRef} (tlog ${tlog})`);
    if (mode === "provenance") {
      await exec.exec("cosign", ["sign", ...sf, "--recursive", "--key", keyRef, subject], { env });
      // the provenance attestation's own log entry (tlog public / private) — what the build-attestation report links
      const att = await exec.getExecOutput("cosign", ["attest", ...sf, "--key", keyRef, "--type", "slsaprovenance1", "--predicate", predicateFile, subject], { env });
      logIndex = tlog === "none" ? "" : tlogIndex(`${att.stdout}\n${att.stderr}`);
      if (sbom && existsSync(sbom)) {
        await exec.exec("cosign", ["attest", ...sf, "--key", keyRef, "--type", "spdxjson", "--predicate", sbom, subject], { env });
        sbomAttested = true;
      } else core.notice("no SBOM file — SBOM attestation skipped");
    } else {
      await exec.exec("cosign", ["attest", ...sf, "--key", keyRef, "--type", "vuln", "--predicate", predicateFile, subject], { env });
    }

    // Round trip with the PUBLIC half only (the pinned key when given), exactly like admission.
    const pubFile = join(tmp, "cosign.pub");
    writeFileSync(pubFile, pinned || pub + "\n");
    const vf = verifyFlags(major, tlog, rekorUrl);
    if (mode === "provenance") {
      const cueFile = join(tmp, "approved-build.cue");
      writeFileSync(cueFile, admissionCue({ org: e.ORG || self.repository.split("/")[0], signerWorkflow: signer || builder.replace(/^https?:\/\/[^/]+\//, "").split("@")[0], refsRegex: refsRegexFor(e.GITHUB_EVENT_NAME || "") }));
      await exec.exec("cosign", ["verify", "--key", pubFile, ...vf, subject], { silent: true });
      await exec.exec("cosign", ["verify-attestation", "--key", pubFile, ...vf, "--type", "slsaprovenance1", "--policy", cueFile, subject], { silent: true });
      if (sbomAttested) await exec.exec("cosign", ["verify-attestation", "--key", pubFile, ...vf, "--type", "spdxjson", subject], { silent: true });
    } else {
      await exec.exec("cosign", ["verify-attestation", "--key", pubFile, ...vf, "--type", "vuln", subject], { silent: true });
    }

    core.setOutput("signed", "true");
    core.setOutput("key-ref", keyRef);
    core.setOutput("public-key-b64", Buffer.from(pub + "\n").toString("base64"));
    core.setOutput("builder-id", builder);
    core.setOutput("provenance-file", mode === "provenance" ? predicateFile : "");
    core.setOutput("sbom-attested", String(sbomAttested));
    core.setOutput("tlog-index", logIndex);
    await core.summary.addRaw([
      `### 🔏 Vault Transit ${mode === "provenance" ? "signature + SLSA provenance" : "vulnerability attestation"}`,
      "",
      "| | |", "|---|---|",
      `| Subject | \`${subject}\` |`,
      `| Key | \`${keyRef}\` (Vault Transit — private half never leaves Vault) |`,
      `| Attestations | ${mode === "provenance" ? `\`slsaprovenance1\`${sbomAttested ? ", `spdxjson`" : ""}` : "`vuln`"} — ${tlog === "none" ? "no transparency log (Rekor)" : tlog === "public" ? "public Rekor" : `private Rekor \`${rekorUrl}\``} |`,
      ...(builder ? [`| Builder | \`${builder}\` (the build job's identity, bound to this run) |`] : []),
      `| Round trip | ✅ verified with ${pinned ? "the pinned public key" : "the exported public key (not pinned)"}${mode === "provenance" ? ` + the approved-build CUE${sbomAttested ? " + the SBOM attestation" : ""}` : ""} |`,
      "", "<details><summary>public key</summary>", "", "```", pub, "```", "</details>", "",
    ].join("\n")).write();
  } catch (err) {
    core.setOutput("signed", "false");
    core.setFailed(`attestation failed: ${(err as Error).message}`);
  } finally {
    if (token && e.VAULT_ADDR) {
      const code = await revokeSelf(e.VAULT_ADDR, token, e.VAULT_CACERT || "");
      if (code !== 204) core.warning(`could not revoke the Vault token (HTTP ${code}); it expires with the role TTL`);
    }
  }
}
