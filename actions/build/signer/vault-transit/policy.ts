// 🔏 vault-transit signer — the PURE signing policy (no I/O, no clock, no env). Every rule here runs
// before the signer touches Vault, except the key rule, which needs the key's metadata and runs right
// after `transit/keys/<key>` is read and before anything is signed. Written so other signing actions
// (actions/docker/attest, plan Task 1.5) can import the same `decide` and flag builders.
//
//   decide({ event, ref, repoVisibility, tlog, signingRefs, mode?, rekorUrl?, key? }) → { ok: true } | { ok: false, reason }
//
// Rules (docs: README.md):
//   1. only `push` / `workflow_dispatch` sign — never pull_request / pull_request_target (untrusted code)
//   2. only refs listed in signing-refs (default main,develop; a bare name = refs/heads/<name>; exact refs only,
//      a wildcard or an empty entry is refused)
//   3. tlog: public only on a PUBLIC repository (an unknown visibility is not public) — a private or
//      internal repo would leak its names and digests to the public Rekor
//   4. tlog: private needs an https rekor-url that is not a public Sigstore host (no credentials, query or
//      fragment); rekor-url is refused with tlog none/public (no ambiguity)
//   5. digest mode has no transparency log (a Transit signature over a statement): tlog must be none
//   6. the Transit key must be an asymmetric signing key that can never leave Vault:
//      exportable=false and allow_plaintext_backup=false

export const MODES = ["cosign", "blob", "digest"] as const;
export type Mode = (typeof MODES)[number];
export const TLOGS = ["none", "public", "private"] as const;
export type Tlog = (typeof TLOGS)[number];

/** Events that may sign. Everything else (pull_request, pull_request_target, schedule, …) is refused. */
export const SIGNING_EVENTS = ["push", "workflow_dispatch"];
/** Transit key types that sign (asymmetric). */
export const SIGNING_KEY_TYPES = ["ecdsa-p256", "ecdsa-p384", "ecdsa-p521", "ed25519", "rsa-2048", "rsa-3072", "rsa-4096"];
export const DEFAULT_SIGNING_REFS = "main,develop";

export interface KeyFacts { exportable: boolean; allowPlaintextBackup: boolean; type?: string }
export interface DecideInput {
  event: string; // github.event_name
  ref: string; // github.ref
  repoVisibility: string; // github.event.repository.visibility: public | private | internal ("" = unknown)
  tlog: string;
  signingRefs: string;
  mode?: string;
  rekorUrl?: string;
  /** set once transit/keys/<key> was read; absent = the pre-Vault check */
  key?: KeyFacts;
}
export type Decision = { ok: true } | { ok: false; reason: string };

const no = (reason: string): Decision => ({ ok: false, reason });

const REF_NAME = /^(?:refs\/(?:heads|tags)\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

/**
 * "main, develop" → exact full refs (a bare name = refs/heads/<name>). signing-refs is caller input, so it can
 * only NARROW the rule: a wildcard (`*`, `refs/*`, `release/*`) or an empty entry (`main,,develop`) is refused —
 * throws. Exact refs only; the Vault role's bound claims stay the real gate.
 */
export function parseRefs(list: string): string[] {
  const v = (list || "").trim();
  if (!v) return [];
  return v.split(/\s*(?:,|\n)\s*/).map((s) => {
    if (!s) throw new Error(`signing-refs has an empty entry (${JSON.stringify(list)})`);
    if (/[*?\[\]]/.test(s)) throw new Error(`signing-refs entry ${JSON.stringify(s)} is a wildcard — only exact refs (main, develop, refs/tags/v1.2.3)`);
    if (!REF_NAME.test(s) || s.split("/").some((x) => x === "." || x === "..")) throw new Error(`signing-refs entry ${JSON.stringify(s)} is not a branch name or a refs/heads|tags/ ref`);
    return s.startsWith("refs/") ? s : `refs/heads/${s}`;
  });
}

/** Exact match only. */
export function refMatches(ref: string, refs: string[]): boolean {
  return refs.includes(ref);
}

/** Public Sigstore transparency logs — never a `private` Rekor. */
export function isPublicSigstoreHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return h === "sigstore.dev" || h.endsWith(".sigstore.dev") || h === "sigstage.dev" || h.endsWith(".sigstage.dev");
}

/** rekor-url for tlog private: https, no credentials/query/fragment, not a public Sigstore host. → reason or "". */
export function rekorUrlProblem(u: string): string {
  let url: URL;
  try { url = new URL(u); } catch { return `rekor-url ${JSON.stringify(u)} is not a URL`; }
  if (url.protocol !== "https:") return "rekor-url must be https://";
  if (url.username || url.password) return "rekor-url must not carry credentials";
  if (url.search || url.hash || u.includes("?") || u.includes("#")) return "rekor-url must not carry a query or fragment";
  if (isPublicSigstoreHost(url.hostname)) return `rekor-url ${url.hostname} is the PUBLIC Sigstore log — tlog: private needs the org's private Rekor (use tlog: public, on a public repository only)`;
  return "";
}

/** The cosign version decides the flag set; an unknown version may silently drop --use-signing-config=false. */
export function cosignVersionProblem(major: number, tlog: Tlog): string {
  if (tlog !== "none" && !(major >= 2)) return `cosign version unknown (\`cosign version --json\` gave no major) — refusing tlog: ${tlog}, whose flags depend on it`;
  return "";
}

export interface TlogInput { tlog: string; repoVisibility: string; rekorUrl?: string }

/**
 * The transparency-log rules alone (rules 3 and 4), for any signer — the vault-transit signer's `decide` and
 * actions/docker/attest's plan both call it before any Vault call.
 */
export function decideTlog(i: TlogInput): Decision {
  const tlog = (i.tlog || "").trim();
  if (!(TLOGS as readonly string[]).includes(tlog)) return no(`tlog must be one of ${TLOGS.join(" | ")} (got ${JSON.stringify(i.tlog)})`);
  const visibility = (i.repoVisibility || "").trim().toLowerCase();
  if (tlog === "public" && visibility !== "public")
    return no(`tlog: public is refused on a ${visibility || "repository of unknown visibility"} — its subject names and digests would be published to the public Rekor; use tlog: private (rekor-url) or none`);
  const rekor = (i.rekorUrl || "").trim();
  if (tlog === "private") {
    if (!rekor) return no("tlog: private needs rekor-url (the private Rekor)");
    const problem = rekorUrlProblem(rekor);
    if (problem) return no(problem);
  } else if (rekor) return no(`rekor-url is only used with tlog: private (tlog is ${tlog})`);
  return { ok: true };
}

export function decide(i: DecideInput): Decision {
  const event = (i.event || "").trim();
  if (event === "pull_request" || event === "pull_request_target") return no(`${event} events never sign (untrusted code); the push build of the merge signs`);
  if (!SIGNING_EVENTS.includes(event)) return no(`event ${JSON.stringify(event)} does not sign (only ${SIGNING_EVENTS.join(", ")})`);

  let refs: string[];
  try { refs = parseRefs(i.signingRefs || DEFAULT_SIGNING_REFS); } catch (e) { return no((e as Error).message); }
  if (!refMatches(i.ref || "", refs)) return no(`${i.ref || "(no ref)"} is not a signing ref (${refs.join(", ")})`);

  if (i.mode !== undefined && !(MODES as readonly string[]).includes(i.mode)) return no(`mode must be one of ${MODES.join(" | ")} (got ${JSON.stringify(i.mode)})`);
  const t = decideTlog(i);
  if (!t.ok) return t;
  if (i.mode === "digest" && i.tlog.trim() !== "none") return no("digest mode writes no transparency log (a Transit signature over a statement): use tlog: none, or mode blob");

  if (i.key) {
    if (i.key.exportable || i.key.allowPlaintextBackup)
      return no(`the Transit key is exportable=${i.key.exportable} allow_plaintext_backup=${i.key.allowPlaintextBackup} — refusing to sign with a key that can leave Vault`);
    if (i.key.type !== undefined && !SIGNING_KEY_TYPES.includes(i.key.type)) return no(`the Transit key type ${JSON.stringify(i.key.type)} cannot sign (want one of ${SIGNING_KEY_TYPES.join(", ")})`);
  }
  return { ok: true };
}

/** `cosign version --json` → major version (0 when unknown). */
export function cosignMajor(versionJson: string): number {
  try {
    const v = (JSON.parse(versionJson) as { gitVersion?: string }).gitVersion || "";
    const m = /^v?(\d+)\./.exec(v);
    return m ? Number(m[1]) : 0;
  } catch { return 0; }
}

export interface FlagInput { major: number; tlog: Tlog; rekorUrl?: string }

/**
 * Key-based signing flags, classic `.sig`/`.att` layout (what policy-controller and `cosign verify --key`
 * read). cosign v3 signs through a signing config by default, which rejects `--tlog-upload=false`; with
 * `--use-signing-config=false` the classic `--tlog-upload` / `--rekor-url` flags apply:
 *   none    → --tlog-upload=false
 *   public  → (cosign's default Rekor, https://rekor.sigstore.dev)
 *   private → --rekor-url <url>
 * tlog none on v3 is byte-identical to actions/docker/attest's signFlags (verified there with v3.1.3).
 */
export function signFlags(f: FlagInput): string[] {
  const v3 = f.major >= 3;
  const out = ["--yes", ...(v3 ? ["--use-signing-config=false"] : [])];
  if (f.tlog === "none") out.push("--tlog-upload=false");
  else if (f.tlog === "private") out.push("--rekor-url", f.rekorUrl || "");
  if (v3) out.push("--new-bundle-format=false");
  return out;
}

/** Verification flags: none → no tlog consulted (the trust root is the key); public → default Rekor; private → --rekor-url. */
export function verifyFlags(f: FlagInput): string[] {
  const out: string[] = [];
  if (f.tlog === "none") out.push("--insecure-ignore-tlog=true");
  else if (f.tlog === "private") out.push("--rekor-url", f.rekorUrl || "");
  if (f.major >= 3) out.push("--new-bundle-format=false");
  return out;
}

/** A human link to a tlog entry ("" when none). */
/** cosign's "tlog entry created with index: N" (sign / attest output) → "N", else "". */
export function tlogIndex(out: string): string {
  return /tlog entry created with index:\s*(\d+)/i.exec(out)?.[1] ?? "";
}

export function tlogLink(tlog: Tlog, index: string, rekorUrl = ""): string {
  if (!index || tlog === "none") return "";
  if (tlog === "public") return `https://search.sigstore.dev/?logIndex=${index}`;
  return `${rekorUrl.replace(/\/+$/, "")}/api/v1/log/entries?logIndex=${index}`;
}

// ── mode manual (owner decision 3) ─────────────────────────────────────────────────────────────────────────
/** The builder reusables whose provenance mode manual accepts. A caller may NARROW this list, never widen it. */
export const BUILDER_WORKFLOWS = [
  "ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml",
  "ohanalabs-ai/github-platform/.github/workflows/oci-build-cicd.yaml",
  "ohanalabs-ai/github-platform/.github/workflows/helm-chart-cicd.yaml",
];

/** "" → every builder; otherwise each entry (comma/newline) must be one of BUILDER_WORKFLOWS. Throws. */
export function signerWorkflows(input: string): string[] {
  const v = (input || "").trim();
  if (!v) return [...BUILDER_WORKFLOWS];
  const out = v.split(/\s*(?:,|\n)\s*/).map((s) => {
    if (!BUILDER_WORKFLOWS.includes(s)) throw new Error(`signer-workflows entry ${JSON.stringify(s)} is not one of our builder reusables (${BUILDER_WORKFLOWS.join(", ")}) — the list can only be narrowed`);
    return s;
  });
  return [...new Set(out)];
}

/**
 * Set (= "manual") by vault-transit-sign.yaml on the signer step of mode manual — and nowhere else. It is
 * DEFENCE IN DEPTH and spoofable (any caller can set an env var); the real control is Vault-side: the role
 * gha-<owner>-manual-signer is bound to job_workflow_ref = ohanalabs-ai/github-platform/.github/workflows/
 * vault-transit-sign.yaml@refs/heads/main (README "Vault roles this needs").
 */
export const MANUAL_GUARD_ENV = "VAULT_TRANSIT_SIGN_REUSABLE";
export const MANUAL_PROVENANCE = ["cosign", "github"] as const;

export const ciKey = (owner: string) => `${owner.toLowerCase()}-ci-images`;
export const mirrorKey = (owner: string) => `${owner.toLowerCase()}-mirror-images`;
export const manualKey = (owner: string) => `${owner.toLowerCase()}-manual-sign`;

/**
 * The key allow-list per mode (replaces a denylist): CI modes (cosign | blob | digest) sign with
 * <owner>-ci-images or <owner>-mirror-images; mode manual (the guard set) with <owner>-manual-sign only.
 * Any other key is refused, so a caller cannot point the signer at a key its role happens to reach.
 */
export function decideKey(i: { owner: string; key: string; manual: boolean }): Decision {
  const owner = i.owner.toLowerCase();
  if (i.manual) return i.key === manualKey(owner) ? { ok: true } : no(`mode manual signs with ${manualKey(owner)} only (got ${i.key})`);
  if (/-manual-sign$/.test(i.key)) return no(`${i.key} is a manual-sign key: only vault-transit-sign.yaml mode manual signs with it, after the provenance check`);
  if (i.key === ciKey(owner) || i.key === mirrorKey(owner)) return { ok: true };
  return no(`transit-key ${i.key} is not allowed: CI modes sign with ${ciKey(owner)} or ${mirrorKey(owner)} only`);
}

/**
 * attest-predicates must never carry provenance: provenance is made ONLY by actions/docker/attest (the builder's
 * own record of the build). A signer that also attested a caller-supplied provenance with the CI key would let
 * any caller with the role forge "built by CI" (key confusion).
 */
export function predicateTypeProblem(type: string): string {
  const t = (type || "").trim();
  if (/^slsaprovenance/i.test(t) || /^https?:\/\/slsa\.dev\/provenance(\/|$)/i.test(t))
    return `predicate type ${t} is provenance: provenance comes only from actions/docker/attest, never from attest-predicates`;
  return "";
}
