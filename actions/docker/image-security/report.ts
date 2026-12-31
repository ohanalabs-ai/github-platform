// Evaluate a Trivy SBOM scan against the policy and write the image-security report.
//
// The report reuses the format of Vionix's `actions/docker/sbom-reporter` (Viasat/vionix and
// ohanalabs-ai/oahana-github, used by docker-compose-devsecops-check-workflow.yaml's `sbom` job):
// `# :jigsaw: SBOM Report` → `## :whale: <image>` → `* Revision:` → a collapsed
// `|Dependency|Version|Type|` table; the same markdown goes to the job summary and to one sticky PR
// comment per image. Below it: the policy verdict, a severity table (total / fixable / unfixed), the
// top fixes, EVERY finding (one collapsible section per severity — also when the threshold is NONE — CLOSED by
// default, every severity: the heading `CRITICAL — 9 finding(s)` stays visible, the table opens on click), and, when
// `keeper-url` is set, links into Artifact Keeper's web UI.
//
// Everything Trivy/the SBOM/the inputs provide is untrusted: it is escaped before it reaches a table.
// The markdown stays within MAX_CHARS (GitHub's comment/summary limit is 65 536): the lowest severities'
// rows are dropped first and the remainder is counted ("… N more findings in the `<artifact>` artifact").
//
// buildReport() is pure (unit-tested by report.test.ts); run() is the github-script entry point.
// Inputs (env): SBOM, TRIVY_JSON, TRIVY_VERSION_JSON (optional: `trivy version --format json`; absent → "unknown"),
// IMAGE, DIGEST, REVISION, THRESHOLD, IGNORE_UNFIXED, SBOM_ORIGIN, OUT_MD, KEEPER_URL, KEEPER_REPOSITORY,
// ARTIFACT_NAME, OUT_META (optional: also write the verdict as JSON — consumed by pr-security-synchronizer.yaml),
// PR_COMMENT_LAYOUT (`card` → also OUT_CARD_SBOM_MD / OUT_CARD_VULNS_MD, the two card sections, within CARD_MAX_CHARS).
// Outputs: status (pass|policy-fail), <severity>-count, blocking-count, package-count.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { repoOf } from "./resolve.ts";
import type { Ctx } from "./types.ts";

export const ORDER = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"] as const;
export type Severity = (typeof ORDER)[number];
/** Stay well under GitHub's 65 536-character comment / summary limit. */
export const MAX_CHARS = 60000;
/** Budget of the scan's two sections (🧾 SBOM + 🛡️ Vulnerability scan) inside the ONE `pr-comment-layout: card` comment,
 *  which also holds 🐳 Build, 🔏 Build attestation and the deploy stamp — together they stay under 65 536. */
export const CARD_MAX_CHARS = 45000;
const DEPS_MAX_CHARS = 20000;
const TOP_FIXES = 15;

interface SpdxPackage {
  SPDXID?: string;
  name?: string;
  versionInfo?: string;
  primaryPackagePurpose?: string;
  externalRefs?: Array<{ referenceLocator?: string }>;
}
interface TrivyVuln {
  VulnerabilityID?: string; PkgName?: string; InstalledVersion?: string; FixedVersion?: string; Severity?: string; Title?: string;
  PrimaryURL?: string;
}
export interface Vuln {
  id: string; pkg: string; installed: string; fixed: string; sev: Severity; title: string;
  url: string; target: string; type: string;
}
export interface ScannerMeta { version: string; dbVersion: string; dbUpdatedAt: string; dbNextUpdate: string }
export interface ReportInput {
  sbom: { packages?: SpdxPackage[] };
  trivy: { Results?: Array<{ Target?: string; Type?: string; Vulnerabilities?: TrivyVuln[] | null }> | null };
  image: string; digest: string; revision: string; sbomOrigin: string;
  threshold: string; ignoreUnfixed: boolean;
  scanner?: ScannerMeta;
  keeperUrl?: string; keeperRepository?: string;
  artifactName?: string;
  maxChars?: number;
}
export interface ReportResult {
  md: string; status: "pass" | "policy-fail";
  /** the same report split for the `card` PR-comment layout: `## 🧾 SBOM` and `## 🛡️ Vulnerability scan` */
  card: { sbom: string; vulns: string };
  counts: Record<Severity, number>; fixable: Record<Severity, number>;
  blocking: Vuln[]; packageCount: number;
  /** findings left out of the markdown to respect the size limit (they stay in the artifact) */
  omitted: number;
  warnings: string[];
}

const UNKNOWN_SCANNER: ScannerMeta = { version: "unknown", dbVersion: "unknown", dbUpdatedAt: "unknown", dbNextUpdate: "unknown" };

/** Trivy + vulnerability-DB versions from `trivy version --format json`; anything unreadable → "unknown". Never throws. */
export function parseTrivyVersion(text: string | undefined): ScannerMeta {
  if (!text) return UNKNOWN_SCANNER;
  try {
    const j = JSON.parse(text) as { Version?: unknown; VulnerabilityDB?: { Version?: unknown; UpdatedAt?: unknown; NextUpdate?: unknown } };
    const str = (v: unknown) => (typeof v === "string" || typeof v === "number") && String(v).trim() ? String(v).trim() : "unknown";
    return { version: str(j.Version), dbVersion: str(j.VulnerabilityDB?.Version), dbUpdatedAt: str(j.VulnerabilityDB?.UpdatedAt), dbNextUpdate: str(j.VulnerabilityDB?.NextUpdate) };
  } catch {
    return UNKNOWN_SCANNER;
  }
}

/** Escape an untrusted string for a markdown table cell / line: no pipes, backticks, tags, brackets or line breaks. */
export function esc(s: string, max = 200): string {
  const t = String(s ?? "").replace(/[\r\n\t]+/g, " ").trim();
  const cut = t.length > max ? t.slice(0, max - 1) + "…" : t;
  return cut
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/\|/g, "\\|").replace(/`/g, "\\`").replace(/\[/g, "\\[").replace(/\]/g, "\\]");
}

/** Link target of a finding: Trivy's PrimaryURL when https, else the AVD page of a CVE id, else none. */
export function findingUrl(id: string, primaryUrl: string): string {
  try {
    const u = new URL(primaryUrl);
    if (u.protocol === "https:" && u.hostname && !u.username && !u.password) {
      return u.href.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/\|/g, "%7C");
    }
  } catch { /* not a URL */ }
  if (/^CVE-\d{4}-\d{4,}$/i.test(id)) return `https://avd.aquasec.com/nvd/${id.toLowerCase()}`;
  return "";
}

function idCell(v: Vuln): string {
  return v.url ? `[${esc(v.id)}](${v.url})` : esc(v.id);
}

/** The Artifact Keeper web-UI links, or a warning when `keeper-url` is not a plain https URL. */
export function keeperLinks(keeperUrl: string, keeperRepository: string, image: string): { lines: string[]; warning?: string } {
  const raw = (keeperUrl || "").trim();
  if (!raw) return { lines: [] };
  let base: string;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || !u.hostname || u.username || u.password) throw new Error("not a plain https URL");
    base = `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return { lines: [], warning: "keeper-url must be a plain https URL — the Artifact Keeper links are omitted" };
  }
  const repo = (keeperRepository || "").trim();
  let warning: string | undefined;
  let repoOk = "";
  if (repo) {
    if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(repo)) repoOk = repo;
    else warning = "keeper-repository has unexpected characters — it is ignored";
  }
  const segs = repoOf(image).split("/");
  const name = (segs.length > 1 && (segs[0].includes(".") || segs[0].includes(":") || segs[0] === "localhost") ? segs.slice(1) : segs).join("/");
  const lines = [
    `* [CRITICAL findings, by artifact](${base}/security/findings?severity=CRITICAL&group_by=artifact)`,
    `* [HIGH findings, by artifact](${base}/security/findings?severity=HIGH&group_by=artifact)`,
    `* [All scans](${base}/security/scans)`,
    `* [Packages named \`${esc(name)}\`](${base}/packages?search=${encodeURIComponent(name)}&format=docker${repoOk ? `&repository=${encodeURIComponent(repoOk)}` : ""})`,
  ];
  if (repoOk) lines.push(`* [Repository ${esc(repoOk)}](${base}/repositories/${encodeURIComponent(repoOk)})`);
  return { lines, warning };
}

function pkgType(p: SpdxPackage): string {
  for (const r of p.externalRefs || []) {
    const loc = r.referenceLocator || "";
    if (loc.startsWith("pkg:")) return loc.slice(4).split("/", 1)[0];
  }
  return (p.primaryPackagePurpose || "").toLowerCase() || "package";
}

function asSeverity(s: string | undefined): Severity {
  const u = (s || "UNKNOWN").toUpperCase();
  return (ORDER as readonly string[]).includes(u) ? (u as Severity) : "UNKNOWN";
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function buildReport(input: ReportInput): ReportResult {
  const threshold = (input.threshold || "CRITICAL").toUpperCase();
  if (!(ORDER as readonly string[]).includes(threshold) && threshold !== "NONE") {
    throw new Error(`severity-threshold must be one of ${[...ORDER, "NONE"].join(", ")}, got ${threshold}`);
  }
  const max = input.maxChars ?? MAX_CHARS;
  const artifact = input.artifactName || "image-security-report";
  const scanner = input.scanner || UNKNOWN_SCANNER;
  const warnings: string[] = [];
  const depsMax = Math.min(DEPS_MAX_CHARS, Math.floor(max / 3));
  const deps: Array<[string, string, string]> = [];
  for (const p of input.sbom.packages || []) {
    if (p.SPDXID === "SPDXRef-DocumentRoot" || (p.primaryPackagePurpose || "") === "CONTAINER") continue;
    deps.push([p.name || "", p.versionInfo || "", pkgType(p)]);
  }
  deps.sort((a, b) => (a[2] === b[2] ? cmp(a[0].toLowerCase(), b[0].toLowerCase()) : cmp(a[2], b[2])));

  // every finding once: identical (id, package, installed) in several Results collapse to the first
  const seen = new Set<string>();
  const vulns: Vuln[] = [];
  for (const res of input.trivy.Results || []) {
    for (const v of res.Vulnerabilities || []) {
      const id = v.VulnerabilityID || "", pkg = v.PkgName || "", installed = v.InstalledVersion || "";
      const key = `${id}\u0000${pkg}\u0000${installed}`;
      if (seen.has(key)) continue;
      seen.add(key);
      vulns.push({
        id, pkg, installed, fixed: v.FixedVersion || "", sev: asSeverity(v.Severity), title: (v.Title || "").slice(0, 90),
        url: findingUrl(id, v.PrimaryURL || ""), target: res.Target || "", type: res.Type || "",
      });
    }
  }
  vulns.sort((a, b) => ORDER.indexOf(a.sev) - ORDER.indexOf(b.sev) || cmp(a.pkg, b.pkg) || cmp(a.id, b.id) || cmp(a.installed, b.installed));
  const counts = Object.fromEntries(ORDER.map((s) => [s, vulns.filter((v) => v.sev === s).length])) as Record<Severity, number>;
  const fixable = Object.fromEntries(ORDER.map((s) => [s, vulns.filter((v) => v.sev === s && v.fixed).length])) as Record<Severity, number>;

  let blocking: Vuln[] = [];
  if (threshold !== "NONE") {
    const atOrAbove = ORDER.slice(0, ORDER.indexOf(threshold as Severity) + 1) as readonly string[];
    blocking = vulns.filter((v) => atOrAbove.includes(v.sev) && (v.fixed || !input.ignoreUnfixed));
  }
  const status = blocking.length ? "policy-fail" : "pass";

  // ---- header + SBOM (Vionix sbom-reporter format, verbatim structure) ----
  const before: string[] = [];
  const w = (s: string) => before.push(s);
  w("# :jigsaw: SBOM Report"); w("");
  w(`## :whale: ${esc(input.image)}`); w("");
  const sbomStart = before.length;
  w(`* Revision: ${esc(input.revision)}`);
  w(`* Digest: \`${esc(input.digest)}\``);
  w(`* SBOM: ${esc(input.sbomOrigin)}`);
  w(`* Scanner: Trivy ${esc(scanner.version)} · vulnerability DB version ${esc(scanner.dbVersion)}, updated ${esc(scanner.dbUpdatedAt)}, next update ${esc(scanner.dbNextUpdate)}`); w("");
  w("<details>"); w("  <summary>Dependencies</summary>"); w("");
  w("|Dependency|Version|Type|"); w("|---|---|----|");
  let depChars = 0, depShown = 0;
  for (const [n, ver, t] of deps) {
    const row = `|${esc(n)}|${esc(ver)}|${esc(t)}|`;
    if (depChars + row.length + 1 > depsMax) break;
    w(row); depChars += row.length + 1; depShown++;
  }
  if (depShown < deps.length) w(`|… ${deps.length - depShown} more in the \`${esc(artifact)}\` artifact||||`);
  w(""); w("</details>"); w("");

  // ---- image security (Trivy on the SBOM) ----
  const icon = status === "pass" ? ":white_check_mark:" : ":x:";
  const vulnStart = before.length;
  const rule = threshold === "NONE" ? "report only" : `fail on ${threshold} or above` + (input.ignoreUnfixed ? ", fixed only" : "");
  w(`## :shield: Vulnerabilities — ${icon} ${status}`); w("");
  w(`* Policy: ${rule}`);
  w(`* Gate: ${status === "pass" ? (threshold === "NONE" ? "pass — report only, nothing blocks" : "pass — no finding at or above the threshold") : `policy-fail — ${blocking.length} blocking finding(s)`}`);
  w(`* Scanner: Trivy on the SBOM (${deps.length} packages)`); w("");
  w("|Severity|Total|Fixable|Unfixed|"); w("|---|---|---|---|");
  for (const s of ORDER) w(`|${s}|${counts[s]}|${fixable[s]}|${counts[s] - fixable[s]}|`);
  w("");

  // ---- top fixes: one upgrade → how many findings it clears ----
  const groups = new Map<string, { pkg: string; fixed: string; n: number; c: number; h: number }>();
  for (const v of vulns) {
    if (!v.fixed) continue;
    const k = `${v.pkg}\u0000${v.fixed}`;
    const g = groups.get(k) || { pkg: v.pkg, fixed: v.fixed, n: 0, c: 0, h: 0 };
    g.n++; if (v.sev === "CRITICAL") g.c++; if (v.sev === "HIGH") g.h++;
    groups.set(k, g);
  }
  const top = [...groups.values()].sort((a, b) => b.c - a.c || b.h - a.h || b.n - a.n || cmp(a.pkg, b.pkg) || cmp(a.fixed, b.fixed)).slice(0, TOP_FIXES);
  if (top.length) {
    w("### Top fixes"); w("");
    for (const g of top) w(`* upgrade ${esc(g.pkg)} to ≥ ${esc(g.fixed)} fixes ${g.n} (${g.c} critical, ${g.h} high)`);
    w("");
  }

  // ---- Artifact Keeper (optional) ----
  const after: string[] = [];
  const keeper = keeperLinks(input.keeperUrl || "", input.keeperRepository || "", input.image);
  if (keeper.warning) warnings.push(keeper.warning);
  if (keeper.lines.length) {
    after.push("## :link: Artifact Keeper", "", ...keeper.lines, "",
      "Keeper shows data for this image only once it is stored in or proxied through a Keeper repository.", "");
  }

  // ---- all findings, one collapsible section per severity, within the size budget ----
  const fixedLen = before.join("\n").length + after.join("\n").length + 400;
  let budget = Math.max(0, max - fixedLen);
  const findings: string[] = [];
  let omitted = 0;
  if (vulns.length) { findings.push("### Findings", ""); budget -= 20; }
  for (const sev of ORDER) {
    const list = vulns.filter((v) => v.sev === sev);
    if (!list.length) continue;
    // closed for every severity (owner ask 2026-12-31: the open CRITICAL/HIGH tables made the comment too long)
    const head = ["<details>", `  <summary>${sev} — ${list.length} finding(s)</summary>`, ""];
    const table = ["|ID|Package|Installed|Fixed|Target / Type|Title|", "|---|---|---|---|---|---|"];
    const note = (n: number) => `… ${n} more finding(s) in the \`${esc(artifact)}\` artifact`;
    const overhead = head.join("\n").length + table.join("\n").length + note(list.length).length + 40;
    const rows: string[] = [];
    let used = head.join("\n").length + note(list.length).length + 40; // header + "N more" line only
    if (budget >= overhead) {
      used = overhead;
      for (const v of list) {
        const where = v.target || v.type ? `${esc(v.target, 120)}${v.type ? ` (${esc(v.type, 40)})` : ""}` : "—";
        const row = `|${idCell(v)}|${esc(v.pkg)}|${esc(v.installed)}|${v.fixed ? esc(v.fixed) : "—"}|${where}|${esc(v.title, 90)}|`;
        if (used + row.length + 1 > budget) break;
        rows.push(row); used += row.length + 1;
      }
    }
    const left = list.length - rows.length;
    omitted += left;
    budget -= used;
    findings.push(...head);
    if (rows.length) findings.push(...table, ...rows);
    if (left) findings.push("", note(left));
    findings.push("", "</details>", "");
  }
  if (omitted) warnings.push(`${omitted} finding(s) omitted from the report to stay under the size limit`);

  const md = [...before, ...findings, ...after].join("\n").replace(/\n+$/, "") + "\n";
  const card = {
    sbom: ["## 🧾 SBOM", "", `* Image: ${esc(input.image)}`, ...before.slice(sbomStart, vulnStart)].join("\n").replace(/\n+$/, "") + "\n",
    vulns: [`## 🛡️ Vulnerability scan — ${icon} ${status}`, ...before.slice(vulnStart + 1), ...findings,
      ...after.map((l) => (l.startsWith("## ") ? `#${l}` : l))].join("\n").replace(/\n+$/, "") + "\n",
  };
  return { md, card, status, counts, fixable, blocking, packageCount: deps.length, omitted, warnings };
}

function readOptional(path: string | undefined): string | undefined {
  try { return path && existsSync(path) ? readFileSync(path, "utf8") : undefined; } catch { return undefined; }
}

export default async function run({ core }: Ctx): Promise<void> {
  const env = process.env;
  let r: ReportResult;
  let cardR: ReportResult | undefined;
  try {
    const input: ReportInput = {
      sbom: JSON.parse(readFileSync(env.SBOM || "sbom.spdx.json", "utf8")),
      trivy: JSON.parse(readFileSync(env.TRIVY_JSON || "trivy.json", "utf8")),
      image: env.IMAGE || "", digest: env.DIGEST || "", revision: env.REVISION || "", sbomOrigin: env.SBOM_ORIGIN || "",
      threshold: env.THRESHOLD || "CRITICAL", ignoreUnfixed: (env.IGNORE_UNFIXED || "false").toLowerCase() === "true",
      scanner: parseTrivyVersion(readOptional(env.TRIVY_VERSION_JSON)),
      keeperUrl: env.KEEPER_URL || "", keeperRepository: env.KEEPER_REPOSITORY || "",
      artifactName: env.ARTIFACT_NAME || "image-security-report",
    };
    r = buildReport(input);
    // `pr-comment-layout: card`: the same report again within the card's smaller budget, split into its two sections
    if ((env.PR_COMMENT_LAYOUT || "").trim() === "card") cardR = buildReport({ ...input, maxChars: CARD_MAX_CHARS });
  } catch (e) {
    return core.setFailed(e instanceof Error ? e.message : String(e));
  }
  for (const m of r.warnings) core.warning(m);
  writeFileSync(env.OUT_MD || "image-security-report.md", r.md);
  if (cardR) {
    writeFileSync(env.OUT_CARD_SBOM_MD || "image-security-card-sbom.md", cardR.card.sbom);
    writeFileSync(env.OUT_CARD_VULNS_MD || "image-security-card-vulns.md", cardR.card.vulns);
  }
  if (env.OUT_META) {
    const threshold = (env.THRESHOLD || "CRITICAL").toUpperCase();
    writeFileSync(env.OUT_META, JSON.stringify({
      version: 1, image: env.IMAGE || "", digest: env.DIGEST || "", revision: env.REVISION || "",
      threshold, ignore_unfixed: (env.IGNORE_UNFIXED || "false").toLowerCase() === "true",
      sbom_origin: env.SBOM_ORIGIN || "", status: r.status, counts: r.counts, blocking: r.blocking.length,
    }));
  }
  await core.summary.addRaw(r.md).write();
  core.setOutput("status", r.status);
  for (const s of ORDER) core.setOutput(`${s.toLowerCase()}-count`, r.counts[s]);
  core.setOutput("blocking-count", r.blocking.length);
  core.setOutput("package-count", r.packageCount);
  core.info(`${env.IMAGE}@${env.DIGEST}: ${r.status} — ${ORDER.map((s) => `${s} ${r.counts[s]}`).join(", ")}; blocking ${r.blocking.length}`);
}
