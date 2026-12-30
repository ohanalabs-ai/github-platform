// 🔏 Build attestation — github-script entry point of docker-multiarch-cicd.yaml's `slsa-report` job.
//
// The trust boundary is THIS job: it re-verifies the digest itself (`gh attestation verify --format json`, or
// `cosign verify` on the keyless path) and takes the certificate claims + the bundle's tlog entry from that output.
// What the build jobs report (attestation-url, the deploy stamp's tlog index) is only displayed, never trusted for
// the level. Writes the `# 🔏 Build attestation` section to the job summary and into ONE sticky comment per image
// (the `<!-- docker-meta… -->` marker of pr-build / ref-build), fork PRs excepted.
//
// Env: NEEDS (toJSON(needs)), ATTEST_MODE, PUSH_ATTESTATIONS, SIGNER_WORKFLOW, TRUSTED_SIGNERS, DECLARED_LEVEL,
//      FAIL_ON_UNVERIFIED, SCAN_MODE, TLOG, REKOR_URL, PUBLIC_KEY, SLSA_ATTESTER, PR_IMAGE_SUFFIX, GH_TOKEN (for gh;
//      never on argv), VERIFY_RETRIES (default 3), VERIFY_RETRY_SECONDS (default 15).
// Outputs: level, markdown, attestation-urls (JSON), rekor-log-indexes (JSON), status, verified, attested_by,
//          summary_markdown (= markdown, for the release-notes step), declared_slsa_build_level, subject, build_type.
import type { Ctx } from "../image-security/types.ts";
import {
  buildSection, markerFor, parseCosignVerify, parseGhVerify, parseTrustedSigners, upsertSection,
  GITHUB_OIDC_ISSUER, SPDX_PREDICATE, type Stamp, type Status, type TlogMode, type Verified,
} from "./attestation.ts";

interface Job { result?: string; outputs?: Record<string, string> }
type Needs = Record<string, Job | undefined>;

export interface Target { buildType: "release" | "ref" | "pr"; subject: string; job: Job }

/** The build this run produced: release > ref > pr (the first that succeeded with an image@sha256 subject). */
export function pickTarget(needs: Needs): Target | undefined {
  const order: Array<[Target["buildType"], string, string]> = [
    ["release", "release-build", "image_subject"], ["ref", "ref-build", "image_subject"], ["pr", "pr-build", "image_ref"],
  ];
  for (const [buildType, name, key] of order) {
    const j = needs[name];
    if (j?.result !== "success") continue;
    const subject = (j.outputs?.[key] || j.outputs?.image_ref || "").trim();
    if (/^[^\s@]+@sha256:[0-9a-f]{64}$/.test(subject)) return { buildType, subject, job: j };
  }
  return undefined;
}

const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));

export default async function run({ core, exec, github, context }: Ctx): Promise<void> {
  const e = process.env;
  let needs: Needs = {};
  try { needs = JSON.parse(e.NEEDS || "{}") as Needs; } catch { return core.setFailed("NEEDS is not JSON"); }
  const declared = (e.DECLARED_LEVEL || "2").trim();
  if (!/^[1-3]$/.test(declared)) return core.setFailed(`slsa-build-level must be 1, 2 or 3 (got '${declared.slice(0, 10)}')`);
  const target = pickTarget(needs);
  if (!target) return core.setFailed("No successful build with an image@sha256 subject is available for the build attestation report.");

  const repository: string = `${context.repo.owner}/${context.repo.repo}`;
  const pr = context.payload?.pull_request;
  const forkPr = target.buildType === "pr" && !!pr && pr.head?.repo?.full_name !== repository;
  const mode = (["github", "cosign", "none"].includes(e.ATTEST_MODE || "") ? e.ATTEST_MODE : "none") as "github" | "cosign" | "none";
  const pushed = (e.PUSH_ATTESTATIONS || "") === "true";
  const signer = (e.SIGNER_WORKFLOW || "").trim();
  const retries = Math.max(1, Number(e.VERIFY_RETRIES || 3) || 3);
  const retryS = Math.max(0, Number(e.VERIFY_RETRY_SECONDS ?? 15) || 0);
  const oci = `oci://${target.subject}`;

  let provenance: Verified | undefined;
  let sbom: Verified | undefined;
  let attestedBy = "none";
  const expected = !forkPr && ((mode === "github" && pushed) || mode === "cosign");

  const gh = async (extra: string[]): Promise<Verified[]> => {
    for (let a = 1; a <= retries; a++) {
      const r = await exec.getExecOutput("gh", ["attestation", "verify", oci, "--repo", repository, "--signer-workflow", signer, "--format", "json", ...extra], { silent: true, ignoreReturnCode: true });
      const v = r.exitCode === 0 ? parseGhVerify(r.stdout) : [];
      if (v.length) return v;
      core.info(`gh attestation verify ${extra.join(" ") || "(provenance)"}: attempt ${a}/${retries} — exit ${r.exitCode}: ${r.stderr.trim().split("\n").pop()?.slice(0, 300) ?? ""}`);
      if (a < retries) await sleep(retryS);
    }
    return [];
  };

  if (!forkPr && mode === "github" && pushed) {
    provenance = (await gh([]))[0];
    if (provenance) { attestedBy = "github"; sbom = (await gh(["--predicate-type", SPDX_PREDICATE]))[0]; }
  } else if (!forkPr && mode === "cosign") {
    const re = `^https://github.com/${signer}@`;
    const id = ["--certificate-identity-regexp", re, "--certificate-oidc-issuer", GITHUB_OIDC_ISSUER];
    const sig = await exec.getExecOutput("cosign", ["verify", ...id, "--output", "json", target.subject], { silent: true, ignoreReturnCode: true });
    const att = await exec.getExecOutput("cosign", ["verify-attestation", "--type", "slsaprovenance1", ...id, target.subject], { silent: true, ignoreReturnCode: true });
    if (sig.exitCode === 0 && att.exitCode === 0) {
      provenance = parseCosignVerify(sig.stdout)[0];
      if (provenance) attestedBy = "cosign";
    } else core.info(`cosign verify exit ${sig.exitCode}, verify-attestation exit ${att.exitCode}`);
  }
  const status: Status = provenance ? "verified" : expected ? "failed" : "not-attested";

  const sa = needs["scan-attest"];
  const tlog = (["none", "public", "private"].includes(e.TLOG || "") ? e.TLOG : "none") as TlogMode;
  const stamp: Stamp = {
    ran: (e.SCAN_MODE || "") === "scan-attest" && !!sa && sa.result !== "skipped",
    stamped: sa?.outputs?.stamped === "true",
    tlog, tlogIndex: sa?.outputs?.["tlog-index"] || "", rekorUrl: e.REKOR_URL || "", publicKey: e.PUBLIC_KEY || "",
  };

  const o = target.job.outputs || {};
  const r = buildSection({
    subject: target.subject, repository, signerWorkflow: signer, trusted: parseTrustedSigners(e.TRUSTED_SIGNERS),
    declaredLevel: declared, mode, status, forkPr, provenance, sbom,
    provenanceUrl: o.provenance_attestation_url || "", sbomUrl: o.sbom_attestation_url || "",
    stamp, attester: { requested: (e.SLSA_ATTESTER || "") === "true" },
    runUrl: `${context.serverUrl}/${repository}/actions/runs/${context.runId}`,
  });

  core.setOutput("level", r.level);
  core.setOutput("markdown", r.md);
  core.setOutput("summary_markdown", r.md);
  core.setOutput("attestation-urls", JSON.stringify(r.attestationUrls));
  core.setOutput("rekor-log-indexes", JSON.stringify(r.rekorLogIndexes));
  core.setOutput("status", status);
  core.setOutput("verified", String(status === "verified"));
  core.setOutput("attested_by", attestedBy);
  core.setOutput("declared_slsa_build_level", declared);
  core.setOutput("subject", target.subject);
  core.setOutput("build_type", target.buildType);
  await core.summary.addRaw(r.md).write();

  // ONE sticky comment per image: the PR (pr build) or the merged PR (ref build of a pull_request closed event).
  let issue = 0;
  let suffix = "";
  if (target.buildType === "pr" && pr && !forkPr) { issue = Number(pr.number); suffix = e.PR_IMAGE_SUFFIX || ""; }
  if (target.buildType === "ref" && o.comment_enabled === "true") { issue = Number(o.pr_number); suffix = o.image_suffix || ""; }
  if (forkPr) core.notice("fork pull request: no attestations and a read-only token — the report is in the job summary only");
  if (Number.isInteger(issue) && issue > 0) {
    const marker = markerFor(suffix);
    try {
      const { owner, repo } = context.repo;
      const comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: issue, per_page: 100 });
      const prev = (comments as Array<{ id: number; body?: string; user?: { type?: string } }>).find((c) => c.user?.type === "Bot" && c.body?.includes(marker));
      const body = upsertSection(prev?.body, marker, r.md);
      if (prev) await github.rest.issues.updateComment({ owner, repo, comment_id: prev.id, body });
      else await github.rest.issues.createComment({ owner, repo, issue_number: issue, body });
      core.info(`🔏 build attestation ${prev ? "updated in" : "added to"} #${issue}`);
    } catch (err) {
      core.warning(`could not write the build attestation comment on #${issue}: ${(err as Error).message}`);
    }
  }

  core.info(`🔏 ${target.subject}: ${status} (${attestedBy}), detected ${r.level}, declared L${declared}`);
  if (status === "failed") {
    const msg = `Provenance verification failed for ${target.subject} (mode ${mode}).`;
    if ((e.FAIL_ON_UNVERIFIED || "true") === "true") core.setFailed(msg);
    else core.warning(`${msg} fail-on-unverified is false.`);
  } else if (status === "not-attested") core.notice(`No provenance for ${target.subject} — informational.`);
}
