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
export interface Verified { predicateType: string; cert: Cert; tlog?: TlogEntry; source: "github" | "cosign" }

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

/**
 * `cosign verify --output json` stdout (keyless) → one Verified per signature. cosign reports the certificate SAN as
 * `optional.Subject` and the old (deprecated-OID) GitHub workflow claims; it does NOT report the runner environment or
 * the Build Config URI, so a cosign-only verification can never be classified above L1 here.
 */
export function parseCosignVerify(text: string): Verified[] {
  let arr: unknown;
  try { arr = JSON.parse(text); } catch { return []; }
  if (!Array.isArray(arr)) return [];
  const out: Verified[] = [];
  for (const x of arr as Array<Record<string, any>>) {
    const o = x?.optional;
    if (!o || typeof o !== "object") continue;
    const p = o.Bundle?.Payload;
    const san = str(o.Subject);
    out.push({
      predicateType: "cosign signature",
      cert: {
        issuer: str(o.Issuer), subjectAlternativeName: san, buildSignerURI: san,
        sourceRepositoryURI: str(o.githubWorkflowRepository) ? `https://github.com/${str(o.githubWorkflowRepository)}` : "",
        sourceRepositoryDigest: str(o.githubWorkflowSha), sourceRepositoryRef: str(o.githubWorkflowRef), buildTrigger: str(o.githubWorkflowTrigger),
        runnerEnvironment: str(o.runnerEnvironment),
      },
      tlog: p ? { logIndex: p.logIndex, integratedTime: p.integratedTime, logId: { keyId: str(p.logID) } } : undefined,
      source: "cosign",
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
export function classifyLevel(cert: Cert | undefined, trusted: string[]): LevelResult {
  if (!cert) return { level: "L0", reason: "no attestation verifies" };
  const env = (cert.runnerEnvironment || "").trim();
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

/** An attestation page URL from the build step, accepted only as https://github.com/<owner>/<repo>/attestations/<id>. */
export function attestationUrl(raw: string, repository: string): string {
  const u = (raw || "").trim();
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/attestations\/(\d{1,20})$/.exec(u);
  return m && m[1].toLowerCase() === repository.toLowerCase() ? u : "";
}

export type Status = "verified" | "not-attested" | "failed";
export interface AttesterInfo { requested: boolean }
export interface SectionInput {
  subject: string;              // image@sha256:…
  repository: string;           // owner/repo
  signerWorkflow: string;       // for --signer-workflow / the cosign identity
  trusted: string[];
  declaredLevel: string;
  mode: "github" | "cosign" | "none";
  status: Status;
  forkPr?: boolean;
  provenance?: Verified; sbom?: Verified;
  provenanceUrl?: string; sbomUrl?: string;
  stamp?: Stamp;
  attester?: AttesterInfo;
  runUrl?: string;
}
export interface SectionResult {
  md: string; level: Level; reason: string;
  attestationUrls: Array<{ kind: string; url: string }>;
  rekorLogIndexes: Array<{ kind: string; logIndex: string; log: "public" | "private" }>;
}

const statusLine = (s: Status, by: string, fork?: boolean) =>
  s === "verified" ? `✅ verified (${by})`
    : s === "not-attested" ? (fork ? "❕ not attested — fork pull request (no attestations, read-only token)" : "❕ not attested (informational)")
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
  const lv = classifyLevel(i.status === "verified" ? cert : undefined, i.trusted);
  const declared = /^[0-3]$/.test(i.declaredLevel) ? `L${i.declaredLevel}` : "";
  const NA = "_not available — no verified certificate_";
  const md: string[] = [];
  const w = (s = "") => md.push(s);

  w("# 🔏 Build attestation"); w();
  w(`**Status:** ${statusLine(i.status, i.provenance?.source || "none", i.forkPr)}`); w();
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
  w(`| Workflow file @ ref | ${cert?.buildConfigURI ? `${code(cert.buildConfigURI, 300)}` : NA} |`);
  w(`| Build signer | ${cert?.buildSignerURI ? `${code(cert.buildSignerURI, 300)}${cert.buildSignerDigest ? ` @ ${code(cert.buildSignerDigest, 64)}` : ""}` : NA} |`);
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
  if (i.mode === "none" || (!i.provenance && !i.sbom)) {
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
      w(`| ${cell} | ${code(v.predicateType, 120)} | ${r.text} |`);
    }
  }
  w();

  if (i.stamp?.ran) {
    const s = i.stamp;
    const r = stampLedger(s);
    if (s.stamped) note("deploy-stamp", r);
    w("### 🔏 Planeo deploy stamp (Vault Transit)"); w();
    w(`* Stamp: ${s.stamped ? "✅ produced and round-trip verified by the deploy-stamp job" : "❕ not produced for this digest"}`);
    w(`* Public ledger record: ${s.stamped ? r.text : "—"}`);
    w("* Not a certificate: the stamp does not change the detected level.");
    w();
  }

  if (i.attester?.requested) {
    w("### 🧾 slsa-framework attester (experimental, v0.1.x)"); w();
    w("* Requested (`slsa-attester: true`): job `slsa-attester` runs in this workflow run. It waits for every other job of the run, so this report cannot wait for it — its result is **not** known here and nothing it produced is verified or attached to the image. See that job's log; its `provenance.intoto.json` stays on its runner.");
    w();
  }

  w("### How to verify it yourself"); w();
  const cmds: string[] = [];
  const oci = `oci://${i.subject}`;
  if (i.mode === "github" && !i.forkPr) {
    cmds.push(shellCommand(["gh", "attestation", "verify", oci, "--repo", i.repository, "--signer-workflow", i.signerWorkflow]));
    cmds.push(shellCommand(["gh", "attestation", "verify", oci, "--repo", i.repository, "--signer-workflow", i.signerWorkflow, "--predicate-type", SPDX_PREDICATE]));
  }
  if (i.mode === "cosign") {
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

  return { md: md.join("\n").replace(/\n+$/, "") + "\n", level: lv.level, reason: lv.reason, attestationUrls, rekorLogIndexes };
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
