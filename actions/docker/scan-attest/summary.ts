// 📋 The Planeo deploy stamp's run summary — ALWAYS written (owner rule 2026-10-13: every workflow
// publishes what it did on every outcome path, never secrets). It CLASSIFIES the two kinds of proof an
// image can carry (owner decision 2026-10-13, products/vionix-cicd/DESIGN-supply-chain-evidence.md):
//
//   🌐 public provenance  — GitHub artifact attestation (public Sigstore / Rekor). Made by the BUILD
//                           (docker-multiarch-cicd `attestation-mode: auto`) for PUBLIC repositories only.
//                           Anyone can verify it; Planeo admission does NOT trust it.
//   🔏 Planeo deploy stamp — scan (docker-image-security) + attest with the org's Vault Transit key
//                           (docker-image-attest). What Planeo admission trusts. Push / dispatch on a
//                           signing ref.
//   🧪 PR stamp           — the same, on a same-repo pull_request, ONLY when the client set
//                           sign-pull-requests; PR key github-pr-images (shared), which admission never trusts.
//
// env: NEEDS (toJSON(needs) of scan + attest [+ attest-vuln]), IMAGE, IMAGE_DIGEST (optional), BUILDER_ID, EVENT_NAME,
//      REF, SIGNING_REFS, SIGN_PULL_REQUESTS, HEAD_REPOSITORY, VISIBILITY (public|private|internal),
//      THRESHOLD, REPO (owner/name)
import { parseRefs, refMatches } from "../attest/policy.ts";
import type { Ctx } from "./types.ts";

type Needs = Record<string, { result?: string; outputs?: Record<string, string> }>;
export type PublicProvenance = "present" | "absent" | "not-applicable" | "unknown";

export interface Classification {
  expectStamp: boolean;      // this run SHOULD produce a stamp (signing ref, or an opted-in same-repo PR)
  expectReason: string;
  scope: "release" | "pull-request";
  stamp: "signed" | "not-signed" | "skipped";
  publicProvenance: PublicProvenance;
  ok: boolean;               // false only when a stamp was expected and not produced (or not verified)
  verdict: string;
}

const icon = (r?: string) =>
  ({ success: "✅", failure: "❌", cancelled: "⏹️", skipped: "⏭️" } as Record<string, string>)[r || ""] || "❔";

export function digestOf(image: string, explicit = ""): string {
  if (/^sha256:[0-9a-f]{64}$/.test(explicit)) return explicit;
  const m = image.match(/@(sha256:[0-9a-f]{64})$/);
  return m ? m[1] : "";
}

export interface PrSigning { signPullRequests: boolean; repository: string; headRepository: string }

export function expectation(eventName: string, ref: string, signingRefs: string, image = "x", pr?: PrSigning): { expect: boolean; reason: string } {
  if (!image) return { expect: false, reason: "nothing was built in this run (no image)" };
  if (eventName === "pull_request_target") {
    return { expect: false, reason: "pull_request_target never gets a stamp (base-branch ref, fork code)" };
  }
  if (eventName === "pull_request") {
    if (!pr?.signPullRequests) {
      return { expect: false, reason: "pull_request: sign-pull-requests is off — the push build of the merge gets the deploy stamp" };
    }
    if (!pr.headRepository || pr.headRepository.toLowerCase() !== pr.repository.toLowerCase()) {
      return { expect: false, reason: `pull_request from ${pr.headRepository || "an unknown head"}: forks never sign` };
    }
    return { expect: true, reason: `same-repo pull_request (${ref}) with sign-pull-requests` };
  }
  const refs = parseRefs(signingRefs);
  if (!refMatches(ref, refs)) return { expect: false, reason: `${ref} is not a signing ref (${refs.join(", ") || "none"})` };
  return { expect: true, reason: `${eventName} on ${ref}` };
}

export function classify(i: {
  needs: Needs; eventName: string; ref: string; signingRefs: string; publicProvenance: PublicProvenance; image?: string; pr?: PrSigning;
}): Classification {
  const e = expectation(i.eventName, i.ref, i.signingRefs, i.image ?? "x", i.pr);
  const scope: Classification["scope"] = i.eventName === "pull_request" ? "pull-request" : "release";
  const a = i.needs.attest;
  const stamp: Classification["stamp"] = a?.outputs?.signed === "true" ? "signed" : a?.result === "skipped" || !a ? "skipped" : "not-signed";
  // signed=true with a failed attest call means the 🛡️ public-key-only re-verification failed: not ok
  const verified = stamp === "signed" && a?.result !== "failure";
  const ok = !e.expect || verified;
  const what = scope === "pull-request" ? "PR stamp" : "deploy stamp";
  const verdict = ok
    ? stamp === "signed"
      ? scope === "pull-request"
        ? "✅ PR stamp produced and verified (PR key — Planeo admission does NOT accept it; the merge's push build gets the deploy stamp)"
        : "✅ Planeo deploy stamp produced — Planeo admission will accept this digest"
      : `⏭️ no ${what} expected — ${e.reason}`
    : stamp === "signed"
      ? `❌ ${what} signed but NOT verified (public-key-only re-verification failed) — see the attest / verify jobs`
      : `❌ ${what} EXPECTED (${e.reason}) but not produced — see the scan / attest jobs`;
  return { expectStamp: e.expect, expectReason: e.reason, scope, stamp, publicProvenance: i.publicProvenance, ok, verdict };
}

export function summaryMarkdown(c: Classification, needs: Needs, f: {
  image: string; digest: string; builderId: string; threshold: string; visibility: string; repo: string;
}): string {
  const sc = needs.scan, a = needs.attest;
  const pp = {
    present: "✅ present — public Sigstore (verify: `gh attestation verify oci://<image> -R " + f.repo + "`)",
    absent: "➖ none for this digest",
    "not-applicable": `➖ n/a — ${f.visibility} repository (GitHub attestations exist only for public repos here)`,
    unknown: "❔ could not be checked (attestations API unavailable)",
  }[c.publicProvenance];
  const st = {
    signed: `✅ signed — \`${a?.outputs?.["key-ref"] || "hashivault://<org>-ci-images"}\` (no public log)${c.scope === "pull-request" ? " — PR key, NOT trusted by admission" : ""}`,
    "not-signed": `❌ not signed (attest ${a?.result || "—"})`,
    skipped: `⏭️ skipped — ${c.expectReason}`,
  }[c.stamp];
  const out: string[] = [
    `## ${c.scope === "pull-request" ? "🧪 PR stamp" : "🔏 Planeo deploy stamp"} — ${c.ok ? (c.stamp === "signed" ? "✅ STAMPED" : "⏭️ NOT EXPECTED") : "❌ MISSING"}`, "",
    c.verdict, "",
    "| Proof | Status | Trusted by |", "|---|---|---|",
    `| 🌐 public provenance (GitHub / Sigstore Rekor) | ${pp} | anyone (public) — not Planeo admission |`,
    `| 🔏 Planeo deploy stamp (scan + Vault attest) | ${st} | Planeo admission (\`<org>-approved-build\`) |`, "",
    "| Stage | Result | Facts |", "|---|---|---|",
    `| 🛡️ scan (docker-image-security) | ${icon(sc?.result)} ${sc?.result || "—"} | status ${sc?.outputs?.status || "—"}, critical ${sc?.outputs?.["critical-count"] ?? "—"}, high ${sc?.outputs?.["high-count"] ?? "—"}, threshold ${f.threshold || "NONE"} |`,
    `| 🔏 attest (docker-image-attest) | ${icon(a?.result)} ${a?.result || "—"} | signed ${a?.outputs?.signed || "—"}, builder \`${a?.outputs?.["builder-id"] || f.builderId || "—"}\` |`,
    // only when the caller opted in (attest-vuln) — the job is skipped otherwise and the row stays out
    ...(needs["attest-vuln"] && needs["attest-vuln"].result !== "skipped"
      ? [`| 🧾 vuln attestation (docker-image-attest, mode vuln) | ${icon(needs["attest-vuln"].result)} ${needs["attest-vuln"].result || "—"} | signed ${needs["attest-vuln"].outputs?.signed || "—"} |`]
      : []),
    "",
    `Image: \`${f.image || "—"}\`${f.digest ? ` · digest \`${f.digest}\`` : ""}`,
  ];
  return out.join("\n");
}

export default async function run({ core, github }: Ctx): Promise<void> {
  const e = process.env;
  let needs: Needs = {};
  try { needs = JSON.parse(e.NEEDS || "{}"); } catch { /* render with what we have */ }
  const image = e.IMAGE || "";
  const digest = digestOf(image, e.IMAGE_DIGEST || "");
  const visibility = (e.VISIBILITY || "").toLowerCase();
  const [owner, repo] = (e.REPO || "/").split("/");
  let publicProvenance: PublicProvenance = visibility === "public" ? "unknown" : "not-applicable";
  if (visibility === "public" && digest && owner && repo) {
    try {
      const r = await github.request("GET /repos/{owner}/{repo}/attestations/{subject_digest}", { owner, repo, subject_digest: digest });
      publicProvenance = (r?.data?.attestations || []).length ? "present" : "absent";
    } catch (err) {
      publicProvenance = (err as { status?: number }).status === 404 ? "absent" : "unknown";
    }
  }
  const pr: PrSigning = { signPullRequests: (e.SIGN_PULL_REQUESTS || "").trim() === "true", repository: e.REPO || "", headRepository: e.HEAD_REPOSITORY || "" };
  const c = classify({ needs, eventName: e.EVENT_NAME || "", ref: e.REF || "", signingRefs: e.SIGNING_REFS || "", publicProvenance, image, pr });
  await core.summary.addRaw(summaryMarkdown(c, needs, {
    image, digest, builderId: e.BUILDER_ID || "", threshold: e.THRESHOLD || "", visibility: visibility || "unknown", repo: e.REPO || "",
  }), true).write();
  core.info(c.verdict);
  if (!c.ok) core.setFailed(c.verdict);
}
