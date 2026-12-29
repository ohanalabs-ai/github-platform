// Pure decisions for the Vault Transit signing path — when to sign, which cosign flags, and the CUE
// the round-trip verification evaluates (the SAME predicate policy the clusters' Sigstore
// policy-controller ClusterImagePolicy asserts — planeo-infra clusters/base/hooks/policy/).
// The transparency-log rules and the cosign flag sets are the vault-transit signer's (one rule set for every
// Vault Transit signer, plan Task 1.5): actions/build/signer/vault-transit/policy.ts.
import { cosignVersionProblem, decideTlog, rekorUrlProblem, signFlags as signerSignFlags, verifyFlags as signerVerifyFlags, type Tlog } from "../../build/signer/vault-transit/policy.ts";

export { cosignVersionProblem, decideTlog, rekorUrlProblem, type Tlog };

export interface SignInputs {
  eventName: string; // github.event_name
  ref: string; // github.ref
  signingRefs: string; // comma/newline list: exact refs or a trailing-* prefix (refs/tags/v*)
  vaultUrl: string;
  vaultRole: string;
  transitKey: string;
  // pull_request signing — the CLIENT's switch (docker-scan-attest `sign-pull-requests`, default false):
  signPullRequests?: boolean;
  repository?: string; // github.repository
  headRepository?: string; // github.event.pull_request.head.repo.full_name
}
export interface Decision { sign: boolean; reason: string; scope: "release" | "pull-request" }

// A pull request signs ONLY with a PR key (*-pr-images; github-pr-images is shared by the orgs — the CUE still pins
// the org): Planeo admission trusts <org>-ci-images, and a
// same-repo branch can edit its own caller — so a PR must never be able to produce a digest admission accepts.
export const PR_KEY_RE = /-pr-images$/;
export const PR_REFS_REGEX = "^refs/pull/[0-9]+/merge$";
export const RELEASE_REFS_REGEX = "^refs/heads/(main|develop)$";
export const isPullRequest = (eventName: string): boolean => eventName === "pull_request";

export function parseRefs(list: string): string[] {
  return list.split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
}

export function refMatches(ref: string, patterns: string[]): boolean {
  return patterns.some((p) => (p.endsWith("*") ? ref.startsWith(p.slice(0, -1)) : ref === p));
}

/**
 * Release signing (scope "release"): push / workflow_dispatch on a ref the caller lists (default main / develop —
 * the refs the admission CUE accepts and the org-wide Vault role is bound to).
 * PR signing (scope "pull-request"): ONLY when the client opts in (`sign-pull-requests`), ONLY a same-repo PR
 * (a fork has no OIDC token, and its code is untrusted), ONLY with a `*-pr-images` key (never the key
 * admission trusts) — Vault binds the PR role to event pull_request + this reusable on main.
 * pull_request_target NEVER signs (its ref is the base branch while it can build a fork's code).
 * Missing configuration is an error, not a silent skip: the caller asked for attestation-mode vault.
 */
export function decide(i: SignInputs): Decision {
  const missing = ([["vault-url", i.vaultUrl], ["vault-role", i.vaultRole], ["transit-key", i.transitKey]] as const)
    .filter(([, v]) => !v.trim()).map(([k]) => k);
  if (missing.length) throw new Error(`Vault attestation needs input(s): ${missing.join(", ")}`);
  if (i.eventName === "pull_request_target") {
    return { sign: false, scope: "release", reason: "pull_request_target never signs (base-branch ref, fork code)" };
  }
  if (isPullRequest(i.eventName)) {
    if (!i.signPullRequests) {
      return { sign: false, scope: "pull-request", reason: "pull_request: sign-pull-requests is off (the client's switch) — the push build of the merge signs" };
    }
    if (!i.repository || !i.headRepository || i.repository.toLowerCase() !== i.headRepository.toLowerCase()) {
      return { sign: false, scope: "pull-request", reason: `pull_request from ${i.headRepository || "an unknown head"}: only same-repo PRs sign (forks have no OIDC token)` };
    }
    if (!PR_KEY_RE.test(i.transitKey.trim())) {
      throw new Error(`a pull_request signs only with a *-pr-images key, got '${i.transitKey}' — never the key admission trusts`);
    }
    return { sign: true, scope: "pull-request", reason: `same-repo pull_request (${i.ref}) — PR key ${i.transitKey}, not trusted by admission` };
  }
  const refs = parseRefs(i.signingRefs);
  if (!refMatches(i.ref, refs)) {
    return { sign: false, scope: "release", reason: `${i.ref} is not a signing ref (${refs.join(", ") || "none configured"})` };
  }
  return { sign: true, scope: "release", reason: `${i.eventName} on ${i.ref}` };
}

/** `cosign version --json` → major version (0 when unknown). */
export function cosignMajor(versionJson: string): number {
  try {
    const v = (JSON.parse(versionJson) as { gitVersion?: string }).gitVersion || "";
    const m = /^v?(\d+)\./.exec(v);
    return m ? Number(m[1]) : 0;
  } catch { return 0; }
}

/**
 * Flags for a key-based signature in the classic `.sig`/`.att` tag layout that policy-controller and
 * `cosign verify --key` read. Default tlog none (today's behaviour): cosign v3 defaults to a signing config
 * (which uploads to the public Rekor) and the new bundle format; `--tlog-upload=false` alone is rejected there
 * ("not supported with --use-signing-config") — verified with cosign v3.1.3. public → cosign's default Rekor;
 * private → --rekor-url. Delegates to the signer's policy.
 */
export function signFlags(major: number, tlog: Tlog = "none", rekorUrl = ""): string[] {
  return signerSignFlags({ major, tlog, rekorUrl });
}

/** Verification: tlog none never consults a transparency log (the trust root is the public key). */
export function verifyFlags(major: number, tlog: Tlog = "none", rekorUrl = ""): string[] {
  return signerVerifyFlags({ major, tlog, rekorUrl });
}

const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A Go-regexp string as a CUE string literal body (backslashes doubled). */
const cueStr = (re: string) => re.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

export interface CueInputs {
  org: string; // the GitHub org whose images the policy covers (planeodev | ohanalabs-ai)
  refsRegex?: string; // default RELEASE_REFS_REGEX; PR_REFS_REGEX for a pull-request stamp
  signerWorkflow: string; // ohanalabs-ai/github-platform/.github/workflows/docker-multiarch-cicd.yaml
  serverUrl?: string;
}

/** The ClusterImagePolicy `approved-build` CUE for one org — same fields and patterns (dots escaped). */
export function admissionCue(i: CueInputs): string {
  const server = (i.serverUrl || "https://github.com").replace(/\/+$/, "");
  const repo = `^${reEscape(server)}/${reEscape(i.org)}/[A-Za-z0-9._-]+$`;
  const ref = i.refsRegex || RELEASE_REFS_REGEX;
  const path = "^\\.github/workflows/.+\\.ya?ml$";
  const builder = `^${reEscape(server)}/${reEscape(i.signerWorkflow)}@`;
  return [
    `predicateType: "https://slsa.dev/provenance/v1"`,
    `predicate: {`,
    `  buildDefinition: {`,
    `    externalParameters: {`,
    `      workflow: {`,
    `        repository: =~"${cueStr(repo)}"`,
    `        ref:        =~"${cueStr(ref)}"`,
    `        path:       =~"${cueStr(path)}"`,
    `      }`,
    `    }`,
    `  }`,
    `  runDetails: {`,
    `    builder: {`,
    `      id: =~"${cueStr(builder)}"`,
    `    }`,
    `  }`,
    `}`,
    ``,
  ].join("\n");
}

/** The ref rule the round-trip verification asserts for this run's stamp. */
export const refsRegexFor = (eventName: string): string => (isPullRequest(eventName) ? PR_REFS_REGEX : RELEASE_REFS_REGEX);
