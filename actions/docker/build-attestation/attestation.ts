// 🔏 Build attestation — the pure half (unit-tested by attestation.test.ts; run.ts is the github-script entry point).
//
// Given what the report job VERIFIED itself (`gh attestation verify --format json`, or `cosign verify` for the keyless
// path) plus what the build jobs reported (attestation ids / urls, the deploy stamp's tlog index), this renders ONE
// markdown section headed `# 🔏 Build attestation` and computes the detected SLSA Build Level.
//
// Trust rules:
// * The level comes ONLY from the verified Fulcio certificate claims (OIDs 1.3.6.1.4.1.57264.1.*), never from the
//   predicate and never from the caller's declared level.
// * Every value that reaches markdown is untrusted (image names, refs, URLs from bundles): it goes through esc() /
//   findingUrl() of ../image-security/report.ts, and every shell command through shellCommand().
// * Missing data is reported as missing, never invented: no bundle → "no transparency-log entry available".
import { esc, findingUrl } from "../image-security/report.ts";

/** Public-good Sigstore Rekor (rekor.sigstore.dev) log id, as `logId.keyId` (base64) in GitHub attestation bundles. */
export const PUBLIC_GOOD_REKOR_KEY_ID = "wNI9atQGlz+VWfO6LRygH4QUfY/8W4RFwiT5i5WRgB0=";
/** The same log id in hex (cosign's old bundle format: `Bundle.Payload.logID`). */
export const PUBLIC_GOOD_REKOR_LOG_ID_HEX = "c0d23d6ad406973f9559f3ba2d1ca01f84147d8ffc5b8445c224f98b9591801d";
export const DEFAULT_TRUSTED_SIGNERS = ["ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml"];
export const SPDX_PREDICATE = "https://spdx.dev/Document/v2.3";
export const SLSA_PREDICATE = "https://slsa.dev/provenance/v1";
export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const CAVEAT = "Detected from certificate claims; this is not a SLSA certification.";

/** Fulcio certificate summary as `gh attestation verify --format json` returns it (`verificationResult.signature.certificate`). */
export interface Cert {
  issuer?: string;
  subjectAlternativeName?: string;
  buildSignerURI?: string;
  buildSignerDigest?: string;
  runnerEnvironment?: string;
  sourceRepositoryURI?: string;
  sourceRepositoryDigest?: string;
  sourceRepositoryRef?: string;
  sourceRepositoryVisibilityAtSigning?: string;
  buildConfigURI?: string;
  buildConfigDigest?: string;
  buildTrigger?: string;
  runInvocationURI?: string;
}
export interface TlogEntry { logIndex?: string | number; logId?: { keyId?: string }; integratedTime?: string | number; kindVersion?: { kind?: string } }
/** One verified attestation, normalized from gh or cosign output. */
export interface Verified { predicateType: string; cert: Cert; tlog?: TlogEntry; source: "github" | "cosign"; identity?: CosignIdentity }

export type Level = "L0" | "L1" | "L2" | "L3";
export interface LevelResult { level: Level; reason: string }

const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

/** esc() inside a code span — unless the value has a backtick (a `\`` cannot be escaped inside a code span): then plain esc() text. */
export function code(s: string, max = 200): string {
  const e = esc(s, max);
  return e.includes("\\`") ? e : `\`${e}\``;
}

/** `gh attestation verify --format json` stdout → verified attestations. Unparseable / empty → []. Never throws. */
export function parseGhVerify(text: string): Verified[] {
  let arr: unknown;
  try { arr = JSON.parse(text); } catch { return []; }
  if (!Array.isArray(arr)) return [];
  const out: Verified[] = [];
  for (const x of arr as Array<Record<string, any>>) {
    const vr = x?.verificationResult;
    const cert = vr?.signature?.certificate;
    if (!cert || typeof cert !== "object") continue;
    const tl = x?.attestation?.bundle?.verificationMaterial?.tlogEntries;
    out.push({ predicateType: str(vr?.statement?.predicateType), cert: cert as Cert, tlog: Array.isArray(tl) && tl.length ? tl[0] : undefined, source: "github" });
  }
  return out;
}

/** What a cosign keyless verification enforced: the identity regexp and OIDC issuer passed to `cosign verify`. */
export interface CosignIdentity { regexp: string; issuer: string }

/**
 * `cosign verify --output json` stdout (keyless) → one Verified per signature whose `critical.image` digest is the
 * subject's (when `digest` is given). Two real shapes (fixtures/cosign-verify.*.json, captured 2026-12-30):
 * * OLD bundle format (cosign v2 `sign`): `optional` carries Issuer, Subject (the certificate SAN), the deprecated
 *   GitHub workflow OIDs 1.3.6.1.4.1.57264.1.1–1.6 (issuer, trigger, sha, workflow name, repository, ref) and
 *   `Bundle.Payload` (logIndex, integratedTime, logID in hex).
 * * NEW Sigstore bundle format (cosign v3 `sign`, the default of the cosign-installer v4 we pin): `optional` is `{}`.
 * Neither carries the runner-environment (1.11), Build Signer URI (1.9) or Build Config URI (1.18) claims, so they are
 * left empty — never derived from the SAN — and a cosign verification is never classified above L1 (classifyLevel).
 * What IS known for both: the certificate matched `identity` (regexp + issuer), because cosign enforced it.
 */
export function parseCosignVerify(text: string, opts: { digest?: string; identity?: CosignIdentity } = {}): Verified[] {
  let arr: unknown;
  try { arr = JSON.parse(text); } catch { return []; }
  if (!Array.isArray(arr)) return [];
  const out: Verified[] = [];
  for (const x of arr as Array<Record<string, any>>) {
    if (!x || typeof x !== "object") continue;
    const o = x.optional && typeof x.optional === "object" ? x.optional : {};
    const got = str(x.critical?.image?.["docker-manifest-digest"]);
    if (opts.digest && got !== opts.digest) continue;
    const p = o.Bundle?.Payload;
    const repo = str(o.githubWorkflowRepository) || str(o["1.3.6.1.4.1.57264.1.5"]);
    const type = str(x.critical?.type);
    out.push({
      predicateType: type ? `cosign signature (${type})` : "cosign signature",
      cert: {
        issuer: str(o.Issuer) || str(o["1.3.6.1.4.1.57264.1.1"]), subjectAlternativeName: str(o.Subject),
        sourceRepositoryURI: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ? `https://github.com/${repo}` : "",
        sourceRepositoryDigest: str(o.githubWorkflowSha) || str(o["1.3.6.1.4.1.57264.1.3"]),
        sourceRepositoryRef: str(o.githubWorkflowRef) || str(o["1.3.6.1.4.1.57264.1.6"]),
        buildTrigger: str(o.githubWorkflowTrigger) || str(o["1.3.6.1.4.1.57264.1.2"]),
      },
      tlog: p ? { logIndex: p.logIndex, integratedTime: p.integratedTime, logId: { keyId: str(p.logID) } } : undefined,
      source: "cosign",
      identity: opts.identity,
    });
  }
  return out;
}

/** Parse `trusted-signer-workflows` (comma / newline separated `owner/repo/.github/workflows/x.yaml`). Bad entries dropped. */
export function parseTrustedSigners(raw: string | undefined): string[] {
  const list = (raw ?? "").split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  const ok = list.filter((s) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/.test(s));
  return ok.length ? ok : list.length ? [] : [...DEFAULT_TRUSTED_SIGNERS];
}

const pathOf = (uri: string) => { const i = uri.lastIndexOf("@"); return i > 0 ? uri.slice(0, i) : uri; };

/**
 * Detected SLSA Build Level, from the VERIFIED certificate only:
 *   L0 no attestation verifies · L1 verifies, runner not github-hosted · L2 github-hosted, signer not allow-listed ·
 *   L3 github-hosted AND Build Signer URI starts with `https://github.com/<allow-listed path>@` AND the signer is a
 *   workflow file distinct from the Build Config (caller) file.
 */
export function classifyLevel(cert: Cert | undefined, trusted: string[], source: Verified["source"] = "github"): LevelResult {
  if (!cert) return { level: "L0", reason: "no attestation verifies" };
  const env = (cert.runnerEnvironment || "").trim();
  if (source === "cosign" && !env) {
    return { level: "L1", reason: "verified by cosign keyless (certificate identity + OIDC issuer); cosign's JSON output carries no runner-environment, Build Signer or Build Config claim, so no level above L1 is detected" };
  }
  if (env !== "github-hosted") {
    return { level: "L1", reason: env ? `verified, but the runner environment is ${code(env, 40)}, not \`github-hosted\`` : "verified, but the certificate carries no runner-environment claim" };
  }
  const signer = cert.buildSignerURI || "";
  const config = cert.buildConfigURI || "";
  const hit = trusted.find((t) => signer.startsWith(`https://github.com/${t}@`));
  if (!hit) return { level: "L2", reason: "verified on a GitHub-hosted runner, but the Build Signer is not on the trusted reusable-workflow allow-list" };
  if (!config || pathOf(signer) === pathOf(config)) {
    return { level: "L2", reason: "verified on a GitHub-hosted runner with an allow-listed signer, but the signer is not a reusable workflow distinct from the caller's workflow (Build Config URI)" };
  }
  return { level: "L3", reason: `verified on a GitHub-hosted runner; signed by the allow-listed reusable workflow ${code(hit)}, distinct from the caller's workflow` };
}

/** POSIX single-quoting: safe bare tokens stay bare, everything else is `'…'` with `'` → `'\''`. */
export function shQuote(s: string): string {
  if (/^[A-Za-z0-9_\-./:=@+,%]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
/** THE command builder for every "verify it yourself" line. */
export function shellCommand(argv: string[]): string {
  // a line break / control character inside a copy-paste command is a hazard even when quoted: refuse the line
  if (argv.some((a) => /[\x00-\x1f\x7f]/.test(a))) return `# ${argv.slice(0, 3).filter((a) => !/[\x00-\x1f\x7f]/.test(a)).join(" ")} … omitted: a value contains control characters`;
  return argv.map(shQuote).join(" ");
}

/** A fenced code block whose fence is longer than any backtick run inside (CommonMark), so values cannot close it. */
export function fenced(lang: string, body: string): string {
  const runs = body.match(/`+/g) || [];
  const n = Math.max(3, ...runs.map((r) => r.length + 1));
  const f = "`".repeat(n);
  return `${f}${lang}\n${body.replace(/\r/g, "")}\n${f}`;
}

const digits = (v: unknown) => { const s = str(v).trim(); return /^\d{1,20}$/.test(s) ? s : ""; };

export interface RekorView { kind: "public" | "private" | "none"; index: string; time: string; url: string; text: string }

/** A Sigstore bundle's first tlog entry → the public-ledger line. Only the public-good Rekor gets a search.sigstore.dev link. */
export function rekorFromEntry(entry: TlogEntry | undefined): RekorView {
  const index = digits(entry?.logIndex);
  if (!entry || !index) return { kind: "none", index: "", time: "", url: "", text: "no transparency-log entry available" };
  const t = digits(entry.integratedTime);
  const time = t ? new Date(Number(t) * 1000).toISOString() : "";
  const keyId = str(entry.logId?.keyId);
  const pub = keyId === PUBLIC_GOOD_REKOR_KEY_ID || keyId.toLowerCase() === PUBLIC_GOOD_REKOR_LOG_ID_HEX;
  const when = time ? ` · integrated ${time}` : "";
  if (!pub) return { kind: "private", index, time, url: "", text: `log index ${index}${when} — private log — no public link` };
  const url = `https://search.sigstore.dev/?logIndex=${index}`;
  return { kind: "public", index, time, url, text: `[Rekor log index ${index}](${url})${when}` };
}

export type TlogMode = "none" | "public" | "private";
export interface Stamp { ran: boolean; stamped: boolean; tlog: TlogMode; tlogIndex: string; rekorUrl: string; publicKey: string }

/** The Vault Transit deploy stamp's ledger line. */
export function stampLedger(s: Stamp): RekorView {
  const index = digits(s.tlogIndex);
  if (s.tlog === "none") return { kind: "none", index: "", time: "", url: "", text: "not logged (tlog: none)" };
  if (s.tlog === "public") {
    if (!index) return { kind: "none", index: "", time: "", url: "", text: "tlog: public, but no log index was reported — no transparency-log entry available" };
    const url = `https://search.sigstore.dev/?logIndex=${index}`;
    return { kind: "public", index, time: "", url, text: `[Rekor log index ${index}](${url})` };
  }
  const base = findingUrl("", s.rekorUrl || "");
  const where = base ? ` in [${esc(base)}](${base})` : " (rekor-url is not a plain https URL — not shown)";
  if (!index) return { kind: "none", index: "", time: "", url: "", text: `tlog: private, but no log index was reported${where}` };
  return { kind: "private", index, time: "", url: base, text: `log index ${index}${where} — private log — no public link` };
}

/** GHCR package page for an image (same logic as the old docker-meta comment step); "" when not a ghcr.io image. */
export function packageUrl(image: string): string {
  const m = /^ghcr\.io\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_./-]+)$/.exec(image.split("@")[0]);
  if (!m) return "";
  return `https://github.com/orgs/${m[1]}/packages/container/package/${m[2].split("/").map(encodeURIComponent).join("%2F")}`;
}

/**
 * The blob page of a workflow file named by a VERIFIED certificate URI (Build Config URI / Build Signer URI):
 * `https://github.com/<owner>/<repo>/.github/workflows/<file>@<ref>` →
 * `https://github.com/<owner>/<repo>/blob/<ref>/.github/workflows/<file>`, with
 *   `refs/heads/x` → `x`, `refs/tags/v` → `v`, a 40-hex sha → the sha,
 *   `refs/pull/N/merge` → `sha` (a merge ref is ephemeral: the caller passes the certificate's source digest).
 * `sha` (optional, 40-hex) wins over the ref whenever it is given AND the URI's repository is `shaRepository`
 * (the repository the digest belongs to). Anything that does not match the strict pattern → "" (shown as plain text).
 */
export function workflowFileUrl(uri: string, sha = "", shaRepository = ""): string {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100})\/(\.github\/workflows\/[A-Za-z0-9_.-]{1,200}\.ya?ml)@([A-Za-z0-9_./-]{1,255})$/.exec(uri || "");
  if (!m) return "";
  const [, owner, repo, file, ref] = m;
  if (repo === "." || repo === ".." || file.split("/").some((p) => p === "." || p === "..")) return "";
  const shaOk = /^[0-9a-f]{40}$/.test(sha) && `${owner}/${repo}`.toLowerCase() === (shaRepository || "").toLowerCase();
  const enc = (r: string) => r.split("/").map(encodeURIComponent).join("/");
  const safeRef = (r: string) => !!r && r.split("/").every((p) => p !== "" && p !== "." && p !== "..");
  let at = "";
  if (shaOk) at = sha;
  else if (/^[0-9a-f]{40}$/.test(ref)) at = ref;
  else if (ref.startsWith("refs/heads/") && safeRef(ref.slice(11))) at = enc(ref.slice(11));
  else if (ref.startsWith("refs/tags/") && safeRef(ref.slice(10))) at = enc(ref.slice(10));
  if (!at) return ""; // refs/pull/N/merge without a sha, or any other shape
  return `https://github.com/${owner}/${repo}/blob/${at}/${file}`;
}

/** `[`uri`](blob url)` when the URI builds a link, else the plain escaped code span of today. */
function workflowCell(uri: string, sha: string, shaRepository: string): string {
  const url = workflowFileUrl(uri, sha, shaRepository);
  const label = code(uri, 300);
  return url && label.startsWith("`") ? `[${label}](${url})` : label;
}

/** owner/repo of a `https://github.com/<owner>/<repo>` URI, else "". */
function repoOfUri(uri: string): string {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)$/.exec(uri || "");
  return m ? m[1] : "";
}

/** An attestation page URL from the build step, accepted only as https://github.com/<owner>/<repo>/attestations/<id>. */
export function attestationUrl(raw: string, repository: string): string {
  const u = (raw || "").trim();
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/attestations\/(\d{1,20})$/.exec(u);
  return m && m[1].toLowerCase() === repository.toLowerCase() ? u : "";
}

export type Status = "verified" | "not-attested" | "failed";
export type BuildType = "pr" | "ref" | "release";

/** The build kind as the header names it. A ref build on workflow_dispatch is not a merge. */
export function buildLabel(buildType: BuildType | undefined, eventName = ""): string {
  if (buildType === "pr") return "PR build";
  if (buildType === "release") return "release build";
  if (buildType === "ref") return eventName === "workflow_dispatch" ? "ref build (workflow_dispatch)" : "merge build";
  return "";
}

export interface SectionInput {
  subject: string;              // image@sha256:…
  repository: string;           // owner/repo
  buildType?: BuildType;
  eventName?: string;
  ref?: string;                 // branch / tag / PR head ref, displayed only
  prAttestOff?: boolean;        // PR build with attest-pull-requests: false
  signerWorkflow: string;       // for --signer-workflow / the cosign identity
  trusted: string[];
  declaredLevel: string;
  mode: "github" | "cosign" | "none";
  status: Status;
  forkPr?: boolean;
  provenance?: Verified; sbom?: Verified;
  provenanceUrl?: string; sbomUrl?: string;
  stamp?: Stamp;
  runUrl?: string;
}
export interface SectionResult {
  md: string; level: Level; reason: string;
  attestationUrls: Array<{ kind: string; url: string }>;
  rekorLogIndexes: Array<{ kind: string; logIndex: string; log: "public" | "private" }>;
  /** `pr-comment-layout: card`: the section as `## 🔏 Build attestation…` without the stamp, and the stamp on its own
   *  (`## 🔏 Planeo deploy stamp…`, "" when no stamp job ran) */
  card: { attestation: string; stamp: string };
}

export const NOT_ATTESTED_BY_SWITCH = "❕ not attested — attest-pull-requests: false";
const statusLine = (s: Status, by: string, fork?: boolean, prOff?: boolean) =>
  s === "verified" ? `✅ verified (${by})`
    : s === "not-attested" ? (fork ? "❕ not attested — fork pull request (no attestations, read-only token)" : prOff ? NOT_ATTESTED_BY_SWITCH : "❕ not attested (informational)")
      : "❌ verification failed — an attestation was expected but does not verify";

function linkOr(url: string, label: string, missing: string): string {
  const u = findingUrl("", url);
  return u ? `[${esc(label)}](${u})` : missing;
}

export function buildSection(i: SectionInput): SectionResult {
  const at = i.subject.lastIndexOf("@");
  const image = at > 0 ? i.subject.slice(0, at) : i.subject;
  const digest = at > 0 ? i.subject.slice(at + 1) : "";
  const cert = i.provenance?.cert;
  const lv = classifyLevel(i.status === "verified" ? cert : undefined, i.trusted, i.provenance?.source);
  const declared = /^[0-3]$/.test(i.declaredLevel) ? `L${i.declaredLevel}` : "";
  const NA = i.status === "verified" && i.provenance?.source === "cosign" ? "_not available — not in cosign's JSON output_" : "_not available — no verified certificate_";
  const md: string[] = [];
  const w = (s = "") => md.push(s);

  const label = buildLabel(i.buildType, i.eventName);
  const ref = (i.ref || "").trim();
  w(`# 🔏 Build attestation${label ? ` — ${label}${ref ? ` · ${code(ref, 120)}` : ""}` : ""}`); w();
  w(`**Status:** ${statusLine(i.status, i.provenance?.source || "none", i.forkPr, i.prAttestOff)}`); w();
  w(`**Detected SLSA Build Level:** ${lv.level} — ${lv.reason}.`);
  w();
  if (declared) w(`**Declared SLSA Build Level:** ${declared}${declared === lv.level ? " (matches the detected level)" : ` — **differs from the detected level ${lv.level}**`}.`);
  else w(`**Declared SLSA Build Level:** ${code(i.declaredLevel, 20)} (not a level 0–3).`);
  w(); w(`> ${CAVEAT}`); w();

  const pkg = packageUrl(image);
  const sha = /^[0-9a-f]{40}$/.test(cert?.sourceRepositoryDigest || "") ? cert!.sourceRepositoryDigest! : "";
  const repoUri = findingUrl("", cert?.sourceRepositoryURI || "");
  w("| | |"); w("|---|---|");
  w(`| Image | ${pkg ? `[${esc(image)}](${pkg})` : `${code(image)}`} |`);
  w(`| Digest | ${/^sha256:[0-9a-f]{64}$/.test(digest) ? `\`${digest}\`` : `${code(digest)} (not a sha256 digest)`} |`);
  w(`| Commit | ${sha && repoUri ? `[\`${sha.slice(0, 7)}\`](${repoUri}/commit/${sha})` : cert ? `${code(cert.sourceRepositoryDigest || "—")}` : NA} |`);
  const id = i.provenance?.source === "cosign" ? i.provenance.identity : undefined;
  if (i.provenance?.source === "cosign" && i.status === "verified") {
    const san = cert?.subjectAlternativeName ? code(cert.subjectAlternativeName, 300) : "not in cosign's JSON output";
    w(`| Certificate identity | ${san}${id ? ` — cosign enforced identity ${code(id.regexp, 300)}, issuer ${code(id.issuer, 120)}` : ""} |`);
  }
  // links only from the verified certificate: the config file at the source commit when the ref is a PR merge ref
  // (ephemeral) — the digest belongs to the source repository —, the signer file at its own digest
  const cfgRef = (cert?.buildConfigURI || "").split("@").pop() || "";
  const cfgSha = /^refs\/pull\/\d+\/merge$/.test(cfgRef) ? sha : "";
  const signerUriRepo = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\/\.github\//.exec(cert?.buildSignerURI || "")?.[1] || "";
  const signerSha = /^[0-9a-f]{40}$/.test(cert?.buildSignerDigest || "") ? cert!.buildSignerDigest! : "";
  w(`| Workflow file @ ref | ${cert?.buildConfigURI ? workflowCell(cert.buildConfigURI, cfgSha, repoOfUri(cert.sourceRepositoryURI || "")) : NA} |`);
  w(`| Build signer | ${cert?.buildSignerURI ? `${workflowCell(cert.buildSignerURI, signerSha, signerUriRepo)}${cert.buildSignerDigest ? ` @ ${code(cert.buildSignerDigest, 64)}` : ""}` : NA} |`);
  w(`| Trigger | ${cert?.buildTrigger ? `${code(cert.buildTrigger, 60)}` : NA} |`);
  w(`| Runner environment | ${cert?.runnerEnvironment ? `${code(cert.runnerEnvironment, 60)}` : NA} |`);
  w(`| Run | ${cert?.runInvocationURI ? linkOr(cert.runInvocationURI, cert.runInvocationURI, `${code(cert.runInvocationURI, 300)}`) : NA} |`);
  w(`| Source visibility | ${cert?.sourceRepositoryVisibilityAtSigning ? `${code(cert.sourceRepositoryVisibilityAtSigning, 30)}` : NA} |`);
  if (i.runUrl) w(`| Report run | ${linkOr(i.runUrl, "this workflow run", "—")} |`);
  w();

  const attestationUrls: SectionResult["attestationUrls"] = [];
  const rekorLogIndexes: SectionResult["rekorLogIndexes"] = [];
  const note = (kind: string, r: RekorView) => { if (r.kind !== "none") rekorLogIndexes.push({ kind, logIndex: r.index, log: r.kind }); };

  w("### GitHub SLSA attestations / public ledger"); w();
  if (i.prAttestOff && !i.provenance && !i.sbom) {
    w("Not attested: this PR build ran with `attest-pull-requests: false` (merge and release builds are attested).");
  } else if (i.mode === "none" || (!i.provenance && !i.sbom)) {
    w(i.mode === "none" ? "No build provenance in this build (`attestation-mode` resolved to `none`)." : "No attestation verified for this digest — no transparency-log entry available.");
  } else {
    w("| Attestation | Predicate type | Public ledger record |"); w("|---|---|---|");
    for (const [kind, v, rawUrl] of [["provenance", i.provenance, i.provenanceUrl], ["sbom", i.sbom, i.sbomUrl]] as const) {
      if (!v) { w(`| ${kind === "provenance" ? "Provenance" : "SBOM"} | — | not verified — no transparency-log entry available |`); continue; }
      const url = attestationUrl(rawUrl || "", i.repository);
      if (url) attestationUrls.push({ kind, url });
      const label = kind === "provenance" ? "Provenance" : "SBOM";
      const cell = url ? `[${label} #${url.split("/").pop()}](${url})` : `${label} (${v.source === "github" ? "attestation page URL not reported by the build step" : "cosign keyless, in the registry"})`;
      const r = rekorFromEntry(v.tlog);
      note(kind, r);
      const ledger = r.kind === "none" && v.source === "cosign" ? "log index not in cosign's JSON output (new Sigstore bundle format) — cosign checked the log inclusion itself" : r.text;
      w(`| ${cell} | ${code(v.predicateType, 120)} | ${ledger} |`);
    }
  }
  w();

  let stampFrom = -1, stampTo = -1;
  if (i.stamp?.ran) {
    stampFrom = md.length;
    const s = i.stamp;
    const r = stampLedger(s);
    if (s.stamped) note("deploy-stamp", r);
    w("### 🔏 Planeo deploy stamp (Vault Transit)"); w();
    w(`* Stamp: ${s.stamped ? "✅ produced and round-trip verified by the deploy-stamp job" : "❕ not produced for this digest"}`);
    w(`* Public ledger record: ${s.stamped ? r.text : "—"}`);
    w("* Not a certificate: the stamp does not change the detected level.");
    w();
    stampTo = md.length;
  }

  w("### How to verify it yourself"); w();
  const cmds: string[] = [];
  const oci = `oci://${i.subject}`;
  if (i.mode === "github" && !i.forkPr && !i.prAttestOff) {
    cmds.push(shellCommand(["gh", "attestation", "verify", oci, "--repo", i.repository, "--signer-workflow", i.signerWorkflow]));
    cmds.push(shellCommand(["gh", "attestation", "verify", oci, "--repo", i.repository, "--signer-workflow", i.signerWorkflow, "--predicate-type", SPDX_PREDICATE]));
  }
  if (i.mode === "cosign" && !i.forkPr && !i.prAttestOff) {
    const re = `^https://github.com/${i.signerWorkflow}@`;
    cmds.push(shellCommand(["cosign", "verify", "--certificate-identity-regexp", re, "--certificate-oidc-issuer", GITHUB_OIDC_ISSUER, i.subject]));
    cmds.push(shellCommand(["cosign", "verify-attestation", "--type", "slsaprovenance1", "--certificate-identity-regexp", re, "--certificate-oidc-issuer", GITHUB_OIDC_ISSUER, i.subject]));
  }
  if (i.stamp?.ran && i.stamp.stamped) {
    const key = i.stamp.publicKey.trim() || "<the transit key's public key (cosign.pub)>";
    cmds.push(shellCommand(["cosign", "verify", "--key", key, "--new-bundle-format=false", ...(i.stamp.tlog === "public" ? [] : ["--insecure-ignore-tlog=true"]), ...(i.stamp.tlog === "private" && findingUrl("", i.stamp.rekorUrl) ? ["--rekor-url", findingUrl("", i.stamp.rekorUrl)] : []), i.subject]));
  }
  for (const r of rekorLogIndexes) if (r.log === "public") cmds.push(shellCommand(["rekor-cli", "get", "--log-index", r.logIndex]));
  if (cmds.length) w(fenced("sh", cmds.join("\n")));
  else w("Nothing to verify for this digest.");
  w();

  const tidy = (l: string[]) => l.join("\n").replace(/\n+$/, "") + "\n";
  const rest = stampFrom >= 0 ? [...md.slice(0, stampFrom), ...md.slice(stampTo)] : [...md];
  rest[0] = `#${rest[0]}`; // # 🔏 Build attestation… → ## (a section of the card)
  const stampLines = stampFrom >= 0 ? md.slice(stampFrom, stampTo) : [];
  if (stampLines.length) stampLines[0] = stampLines[0].replace(/^### /, "## ");
  return {
    md: tidy(md), level: lv.level, reason: lv.reason, attestationUrls, rekorLogIndexes,
    card: { attestation: tidy(rest), stamp: stampLines.length ? tidy(stampLines) : "" },
  };
}

/** Replace (or append) the `<!-- build-attestation:start -->…end -->` block inside a sticky comment body. */
export const SECTION_START = "<!-- build-attestation:start -->";
export const SECTION_END = "<!-- build-attestation:end -->";
export function upsertSection(body: string | undefined, marker: string, section: string): string {
  const block = `${SECTION_START}\n${section.trimEnd()}\n${SECTION_END}`;
  const b = body || "";
  if (!b.includes(marker)) return `${marker}\n${block}\n`;
  const s = b.indexOf(SECTION_START), e = b.indexOf(SECTION_END);
  if (s >= 0 && e > s) return b.slice(0, s) + block + b.slice(e + SECTION_END.length);
  return `${b.trimEnd()}\n\n${block}\n`;
}

/** The sticky-comment marker per image (same as pr-build / ref-build's docker-meta comment). */
export function markerFor(suffix: string): string {
  const s = (suffix || "").replace(/-->/g, "").replace(/[\r\n]/g, "");
  return `<!-- docker-meta${s ? ": " + s : ""} -->`;
}
