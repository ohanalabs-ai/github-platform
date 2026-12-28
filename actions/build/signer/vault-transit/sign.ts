// 🔏 vault-transit signer — the ONE Vault Transit signing primitive (owner decision 1, 2026-12-26), run by
// actions/github-script:  const { default: run } = await import(`${HELPERS}/sign.ts`); await run({ core, exec, github, context });
//
//   policy (policy.ts, pure — BEFORE any Vault call) → load the pinned public key → GitHub OIDC → Vault JWT
//   login (JWT and client token masked first) → transit/keys/<key> read + key policy → sign → verify → revoke
//   the token in `finally`, same step.
//
//   mode digest  canonical statement (https://vionix.dev/digest-signature/v1, the same as sign-digest) →
//                Transit sign → local verify with node:crypto. No cosign, no transparency log.
//   mode blob    cosign sign-blob --key hashivault://<key> --bundle <file> <file>, then cosign verify-blob.
//   mode cosign  cosign sign <ref>@sha256:… (+ cosign attest per predicate), then cosign verify (+ verify-attestation).
//
// Mode manual (vault-transit-sign.yaml only, guard env VAULT_TRANSIT_SIGN_REUSABLE=manual): signs with
// <owner>-manual-sign ONLY after provenance.ts verified, in the same login, that the subject was built by one of
// our builder reusables — with the CI key's public half read from Vault (transit/keys/<owner>-ci-images). A
// `*-manual-sign` key without the guard is refused. The guard is defence in depth and spoofable; the real
// control is the Vault role's job_workflow_ref binding (README "Vault roles this needs").
//
// Verification uses the PINNED public key (input public-key: a file path or a commit-pinned https URL) when given — a key
// that does not match the signing key fails the step — otherwise Vault's own public key, with a summary warning.
// The Vault token reaches cosign ONLY through the child-process env of the sign/attest exec (never argv, never
// exportVariable); the verify execs get no token at all.
//
// env: MODE SUBJECT SUBJECT_NAME VAULT_URL VAULT_AUTH_PATH VAULT_ROLE VAULT_AUDIENCE VAULT_CA_CERT TRANSIT_PATH
//      TRANSIT_KEY TLOG REKOR_URL PUBLIC_KEY ATTEST_PREDICATES SIGNING_REFS EVENT_NAME REF REPO_VISIBILITY OWNER
//      (+ mode manual: VAULT_TRANSIT_SIGN_REUSABLE MANUAL_PROVENANCE MANUAL_SIGNER_WORKFLOWS GH_TOKEN)
//      (+ GITHUB_REPOSITORY GITHUB_REF GITHUB_SHA GITHUB_RUN_ID GITHUB_WORKFLOW_REF for the statement; RUNNER_TEMP)
// outputs: signature, key-version, public-key-b64, verified, tlog-index, bundle-path, statement-b64
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { decodeCa, loginFromEnv, type Http, type Vault } from "../../../secrets/vault/lib/client.ts";
import { statement, validateSubject, verifyStatement, type Signer } from "../../../secrets/vault/lib/sign-digest.ts";
import { loadPublicKey, sameKey } from "./keys.ts";
import { ciKey, cosignMajor, cosignVersionProblem, decide, decideKey, MANUAL_GUARD_ENV, predicateTypeProblem, MANUAL_PROVENANCE, signerWorkflows, signFlags, tlogLink, verifyFlags, type Mode, type Tlog } from "./policy.ts";
import { verifyProvenance } from "./provenance.ts";

// Minimal shapes of what actions/github-script injects (type-only, erased at load time).
export interface Core {
  getIDToken(audience?: string): Promise<string>;
  setSecret(value: string): void;
  setOutput(name: string, value: string | number): void;
  setFailed(message: string): void;
  info(message: string): void;
  warning(message: string): void;
  summary: { addRaw(text: string, addEOL?: boolean): { write(): Promise<unknown> } };
}
export interface ExecOptions { env?: Record<string, string>; silent?: boolean; ignoreReturnCode?: boolean; input?: Buffer }
export interface Exec { getExecOutput(cmd: string, args?: string[], opts?: ExecOptions): Promise<{ exitCode: number; stdout: string; stderr: string }> }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface Ctx { core: Core; exec: Exec; github?: any; context?: any }
export interface Deps {
  /** the Vault HTTP function (tests inject a fake Vault) */
  http?: Http;
  /** GET an https URL as text (the pinned public key) */
  fetchText?: (url: string) => Promise<string>;
  now?: () => Date;
}

export interface Predicate { type: string; file: string }
export interface Inputs {
  mode: Mode;
  subject: string;
  subjectName: string;
  transitPath: string;
  transitKey: string;
  tlog: Tlog;
  rekorUrl: string;
  publicKey: string;
  predicates: Predicate[];
  owner: string; // lower-cased (key names)
  org: string; // as given (provenance URLs)
  /** mode manual (the reusable's guard env is set) */
  manual: boolean;
  manualProvenance: string;
  manualWorkflows: string[];
}

const IMAGE_REF = /^[A-Za-z0-9][A-Za-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/;
const KEY = /^[A-Za-z0-9._-]+$/;

/** `spdxjson=<file>,cyclonedx=<file>` (comma or newline) → predicates; a provenance type is refused. */
export function parsePredicates(s: string): Predicate[] {
  return (s || "").split(/[\n,]/).map((x) => x.trim()).filter(Boolean).map((e) => {
    const i = e.indexOf("=");
    const type = i > 0 ? e.slice(0, i).trim() : "";
    const file = i > 0 ? e.slice(i + 1).trim() : "";
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(type) || !file) throw new Error(`attest-predicates entry ${JSON.stringify(e)} must be <type>=<file>`);
    const pp = predicateTypeProblem(type);
    if (pp) throw new Error(`refused: ${pp}`);
    return { type, file };
  });
}

/** env → validated inputs (no I/O). */
export function parseInputs(env: NodeJS.ProcessEnv): Inputs {
  const mode = (env.MODE || "").trim() as Mode;
  if (!["cosign", "blob", "digest"].includes(mode)) throw new Error(`mode must be cosign | blob | digest (got ${JSON.stringify(env.MODE || "")})`);
  let subject = (env.SUBJECT || "").trim();
  const subjectName = (env.SUBJECT_NAME || "").trim();
  if (mode === "digest") validateSubject(subject, subjectName);
  else if (mode === "cosign") {
    subject = subject.replace(/^oci:\/\//, "");
    if (!IMAGE_REF.test(subject)) throw new Error("subject must be pinned by digest for mode cosign: <registry>/<repo>@sha256:<64 hex> (a tag can move after signing)");
  } else if (!subject) throw new Error("subject (a file path) is required for mode blob");
  else if (subject.startsWith("-")) throw new Error("subject must not start with '-' (cosign would read it as a flag); prefix it with ./");
  const owner = (env.OWNER || "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(owner)) throw new Error(`invalid OWNER ${JSON.stringify(env.OWNER || "")} (the repository owner)`);
  const transitKey = (env.TRANSIT_KEY || "").trim() || ciKey(owner);
  if (!KEY.test(transitKey)) throw new Error(`invalid transit-key ${JSON.stringify(transitKey)}`);
  const predicates = parsePredicates(env.ATTEST_PREDICATES || "");
  if (predicates.length && mode !== "cosign") throw new Error("attest-predicates is only for mode cosign");
  const manual = (env[MANUAL_GUARD_ENV] || "").trim() === "manual";
  const mk = decideKey({ owner, key: transitKey, manual });
  if (!mk.ok) throw new Error(`refused: ${mk.reason}`);
  let manualProvenance = "";
  let manualWorkflows: string[] = [];
  if (manual) {
    if (mode === "digest") throw new Error("mode manual signs as cosign | blob, not digest");
    manualProvenance = (env.MANUAL_PROVENANCE || "").trim();
    if (!(MANUAL_PROVENANCE as readonly string[]).includes(manualProvenance)) throw new Error(`mode manual needs manual-provenance: cosign | github (got ${JSON.stringify(manualProvenance)})`);
    if (manualProvenance === "cosign" && mode !== "cosign") throw new Error("provenance cosign verifies an image attestation: sign as cosign, or use provenance github for a file");
    manualWorkflows = signerWorkflows(env.MANUAL_SIGNER_WORKFLOWS || "");
  }
  return {
    mode, subject, subjectName, transitKey, predicates, owner, org: (env.OWNER || "").trim(), manual, manualProvenance, manualWorkflows,
    transitPath: (env.TRANSIT_PATH || "transit").trim(),
    tlog: ((env.TLOG || "none").trim() || "none") as Tlog,
    rekorUrl: (env.REKOR_URL || "").trim(),
    publicKey: (env.PUBLIC_KEY || "").trim(),
  };
}

export { loadPublicKey, sameKey } from "./keys.ts";

/** Variables cosign may see (allow-list): nothing of the runner's, github-script's or the job's credentials. */
export const COSIGN_ENV_NAMES = ["PATH", "HOME", "TMPDIR", "DOCKER_CONFIG", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];
export function cosignEnvAllowed(name: string): boolean {
  if (COSIGN_ENV_NAMES.includes(name)) return true;
  if (name.startsWith("SIGSTORE_")) return true;
  return name.startsWith("COSIGN_") && name !== "COSIGN_PASSWORD";
}

/**
 * The env of a cosign child process, built from an allow-list (never INPUT_*, ACTIONS_*, GITHUB_TOKEN or a
 * caller's VAULT_*). The Vault variables (VAULT_ADDR, VAULT_TOKEN, VAULT_NAMESPACE, VAULT_CACERT,
 * TRANSIT_SECRET_ENGINE_PATH) are added only for the sign/attest calls (`vault` given).
 */
export function cosignEnv(base: NodeJS.ProcessEnv, vault: { url: string; token: string; namespace?: string } | null, transitPath: string, caFile: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && cosignEnvAllowed(k)) env[k] = v;
  if (vault) {
    env.VAULT_ADDR = vault.url;
    env.VAULT_TOKEN = vault.token;
    env.TRANSIT_SECRET_ENGINE_PATH = transitPath;
    if (vault.namespace) env.VAULT_NAMESPACE = vault.namespace;
    if (caFile) env.VAULT_CACERT = caFile;
  }
  return env;
}

export function signArgs(i: Inputs, major: number, bundle: string): string[][] {
  const key = `hashivault://${i.transitKey}`;
  const f = signFlags({ major, tlog: i.tlog, rekorUrl: i.rekorUrl });
  if (i.mode === "blob") return [["sign-blob", ...f, "--key", key, "--bundle", bundle, i.subject]];
  return [
    ["sign", ...f, "--key", key, i.subject],
    ...i.predicates.map((p) => ["attest", ...f, "--key", key, "--type", p.type, "--predicate", p.file, i.subject]),
  ];
}

export function verifyArgs(i: Inputs, major: number, pubFile: string, bundle: string): string[][] {
  const f = verifyFlags({ major, tlog: i.tlog, rekorUrl: i.rekorUrl });
  if (i.mode === "blob") return [["verify-blob", "--key", pubFile, "--bundle", bundle, ...f, i.subject]];
  return [
    ["verify", "--key", pubFile, ...f, i.subject],
    ...i.predicates.map((p) => ["verify-attestation", "--key", pubFile, ...f, "--type", p.type, i.subject]),
  ];
}

export function tlogIndex(out: string): string {
  return /tlog entry created with index:\s*(\d+)/i.exec(out)?.[1] ?? "";
}

export interface Report {
  mode: string; subject: string; subjectName: string; key: string; transitPath: string; version: number;
  tlog: string; tlogIndex: string; rekorUrl: string; pinned: boolean; verified: boolean | null;
  revoked: boolean | null; error: string; bundle: string;
  /** mode manual: "" (not manual) | the provenance check's outcome */
  provenance: string;
}

export function summaryMarkdown(r: Report): string {
  const head = r.error ? "❌ failed" : r.verified ? "✅ signed + verified" : "❌ signed, NOT verified";
  const link = tlogLink(r.tlog as Tlog, r.tlogIndex, r.rekorUrl);
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/`/g, "'");
  const rows = [
    `| subject | \`${esc(r.subjectName || r.subject || "—")}\`${r.subjectName && r.subject && r.subjectName !== r.subject ? ` (\`${esc(r.subject)}\`)` : ""} |`,
    `| mode | \`${r.mode || "—"}\` |`,
    `| key | \`${r.transitPath}/keys/${r.key}\`${r.version ? ` v${r.version}` : ""} (Vault Transit; the private half never leaves Vault) |`,
    `| transparency log | ${r.tlog === "none" || !r.tlog ? "none" : `${r.tlog}${link ? ` — [entry ${r.tlogIndex}](${link})` : r.tlogIndex ? ` — entry ${r.tlogIndex}` : ""}`} |`,
    ...(r.bundle ? [`| bundle | \`${r.bundle}\` |`] : []),
    ...(r.provenance ? [`| provenance (mode manual) | ${r.provenance.replace(/\|/g, "\\|")} |`] : []),
    `| verified | ${r.verified === null ? "—" : r.verified ? "✅ yes" : "❌ NO"} with ${r.pinned ? "the pinned public key" : "Vault's public key"} |`,
    `| Vault token | ${r.revoked === null ? "not issued" : r.revoked ? "revoked ✅" : "⚠️ NOT revoked (expires with its TTL)"} |`,
  ];
  const warn = r.pinned || r.verified === null ? "" : "\n> ⚠️ The public key is **not pinned** (input `public-key`): verified with the key Vault returned at sign time, which proves the round trip, not the key's identity.\n";
  return `## 🔏 Vault Transit signature — ${head}\n\n${r.error ? `${esc(r.error)}\n\n` : ""}| | |\n|---|---|\n${rows.join("\n")}\n${warn}`;
}

export default async function run({ core, exec }: Ctx, deps: Deps = {}): Promise<void> {
  const env = process.env;
  const r: Report = {
    mode: (env.MODE || "").trim(), subject: (env.SUBJECT || "").trim(), subjectName: (env.SUBJECT_NAME || "").trim(),
    key: (env.TRANSIT_KEY || "").trim(), transitPath: (env.TRANSIT_PATH || "transit").trim(), version: 0,
    tlog: (env.TLOG || "none").trim(), tlogIndex: "", rekorUrl: (env.REKOR_URL || "").trim(), pinned: !!(env.PUBLIC_KEY || "").trim(),
    verified: null, revoked: null, error: "", bundle: "", provenance: "",
  };
  for (const k of ["signature", "key-version", "public-key-b64", "tlog-index", "bundle-path", "statement-b64"]) core.setOutput(k, "");
  core.setOutput("verified", "false");
  let vault: Vault | null = null;
  try {
    const i = parseInputs(env);
    r.subject = i.subject;
    r.key = i.transitKey;
    // 1. policy, before any Vault call
    if (i.manual) {
      r.provenance = "not checked";
      if ((env.EVENT_NAME || "") !== "workflow_dispatch") throw new Error(`refused: mode manual is dispatched by hand (workflow_dispatch), not ${env.EVENT_NAME || "(no event)"}`);
    }
    const pre = decide({ event: env.EVENT_NAME || "", ref: env.REF || "", repoVisibility: env.REPO_VISIBILITY || "", tlog: i.tlog, signingRefs: env.SIGNING_REFS || "", mode: i.mode, rekorUrl: i.rekorUrl });
    if (!pre.ok) throw new Error(`refused: ${pre.reason}`);
    if (i.mode === "blob" && !(existsSync(i.subject) && statSync(i.subject).isFile())) throw new Error(`subject ${i.subject} is not a file`);
    for (const p of i.predicates) if (!existsSync(p.file)) throw new Error(`predicate file ${p.file} (${p.type}) does not exist`);
    const pinned = i.publicKey ? await loadPublicKey(i.publicKey, deps.fetchText) : "";
    const tmp = join(env.RUNNER_TEMP || tmpdir(), "vault-transit-signer");
    mkdirSync(tmp, { recursive: true });
    const ca = (env.VAULT_CA_CERT || "").trim();
    let caFile = "";
    if (ca && i.mode !== "digest") {
      caFile = join(tmp, "vault-ca.pem");
      writeFileSync(caFile, decodeCa(ca));
    }

    // the cosign flag set depends on its version: an unknown version with a tlog fails here, before any Vault call
    let major = 0;
    if (i.mode !== "digest") {
      major = cosignMajor((await exec.getExecOutput("cosign", ["version", "--json"], { silent: true, ignoreReturnCode: true })).stdout);
      const vp = cosignVersionProblem(major, i.tlog);
      if (vp) throw new Error(`refused: ${vp}`);
    }

    // 2. login (masks the JWT and the token before any log line)
    vault = await loginFromEnv(core, env, deps.http);

    // 3. key facts + key policy
    const k = await vault.transitKey(i.transitPath, i.transitKey);
    const kd = decide({ event: env.EVENT_NAME || "", ref: env.REF || "", repoVisibility: env.REPO_VISIBILITY || "", tlog: i.tlog, signingRefs: env.SIGNING_REFS || "", mode: i.mode, rekorUrl: i.rekorUrl, key: k });
    if (!kd.ok) throw new Error(`refused: ${kd.reason}`);
    const latestPem = k.publicKeyPem(k.latestVersion);
    if (!latestPem) throw new Error(`transit/keys/${i.transitKey} v${k.latestVersion} has no public key`);
    if (pinned && !sameKey(pinned, latestPem))
      throw new Error(`the pinned public key does not match ${i.transitPath}/keys/${i.transitKey} v${k.latestVersion} — refusing to sign with a key the verifier will not accept`);

    // 4. mode manual: our builder's provenance, verified with the CI key's public half FROM VAULT (same login)
    if (i.manual) {
      r.provenance = "❌ refused";
      const ck = await vault.transitKey(i.transitPath, ciKey(i.owner));
      const wf = await verifyProvenance(core, exec, {
        kind: i.manualProvenance, subject: i.subject, signerMode: i.mode, org: i.org, workflows: i.manualWorkflows,
        ciPem: ck.publicKeyPem(ck.latestVersion), major, tmp, baseEnv: cosignEnv(env, null, i.transitPath, ""), ghToken: env.GH_TOKEN || "",
      });
      r.provenance = `✅ built by \`${wf}\` (${i.manualProvenance}${i.manualProvenance === "cosign" ? `, ${i.transitPath}/keys/${ciKey(i.owner)} v${ck.latestVersion} from Vault` : ""})`;
    }

    let verified: boolean;
    if (i.mode === "digest") {
      const signer: Signer = { repository: env.GITHUB_REPOSITORY || "", ref: env.GITHUB_REF || "", sha: env.GITHUB_SHA || "", run_id: env.GITHUB_RUN_ID || "", workflow: env.GITHUB_WORKFLOW_REF || "" };
      const stmt = statement(i.subject, i.subjectName, signer, i.transitKey, (deps.now ? deps.now() : new Date()).toISOString());
      const s = await vault.transitSign(i.transitPath, i.transitKey, Buffer.from(stmt, "utf8").toString("base64"));
      r.version = s.keyVersion;
      const vaultPem = s.keyVersion === k.latestVersion ? latestPem : (await vault.transitKey(i.transitPath, i.transitKey)).publicKeyPem(s.keyVersion);
      try { verified = verifyStatement(stmt, s.signature, pinned || vaultPem); } catch { verified = false; }
      core.setOutput("signature", s.signature);
      core.setOutput("statement-b64", Buffer.from(stmt, "utf8").toString("base64"));
      core.setOutput("public-key-b64", Buffer.from(vaultPem, "utf8").toString("base64"));
    } else {
      r.version = k.latestVersion; // cosign's hashivault KMS signs with the latest version
      const bundle = i.mode === "blob" ? join(tmp, `${basename(i.subject)}.cosign-bundle.json`) : "";
      const withToken = cosignEnv(env, vault, i.transitPath, caFile);
      let signature = "";
      for (const args of signArgs(i, major, bundle)) {
        const o = await exec.getExecOutput("cosign", args, { env: withToken, ignoreReturnCode: true });
        if (o.exitCode !== 0) {
          // stderr goes to the (masked) log only, never into the step summary
          core.warning(`cosign ${args[0]}: ${(o.stderr || "").trim().split("\n").slice(-2).join(" ").slice(0, 300)}`);
          throw new Error(`cosign ${args[0]} failed (exit ${o.exitCode}) — see the step log`);
        }
        r.tlogIndex = r.tlogIndex || tlogIndex(`${o.stdout}\n${o.stderr}`);
        if (args[0] === "sign-blob") signature = (o.stdout || "").trim().split("\n").filter(Boolean).at(-1) || "";
      }
      // verify with the public half only — no Vault token in this env
      const pubFile = join(tmp, "verify.pub");
      writeFileSync(pubFile, pinned || latestPem);
      const noToken = cosignEnv(env, null, i.transitPath, "");
      verified = true;
      for (const args of verifyArgs(i, major, pubFile, bundle)) {
        const o = await exec.getExecOutput("cosign", args, { env: noToken, ignoreReturnCode: true, silent: true });
        if (o.exitCode !== 0) {
          verified = false;
          core.warning(`cosign ${args[0]} failed (exit ${o.exitCode}): ${(o.stderr || "").trim().split("\n").slice(-2).join(" ").slice(0, 300)}`);
          break;
        }
      }
      r.bundle = bundle;
      core.setOutput("signature", signature);
      core.setOutput("bundle-path", bundle);
      core.setOutput("tlog-index", r.tlogIndex);
      core.setOutput("public-key-b64", Buffer.from(latestPem, "utf8").toString("base64"));
    }
    r.verified = verified;
    core.setOutput("key-version", String(r.version));
    core.setOutput("verified", String(verified));
    if (!verified) throw new Error(`the signature did not verify with ${pinned ? "the pinned public key" : "Vault's public key"}`);
    core.info(`🔏 signed ${r.subjectName || i.subject} with ${i.transitPath}/keys/${i.transitKey} v${r.version} — verified${pinned ? " with the pinned key" : ""}`);
  } catch (e) {
    r.error = (e as Error).message;
  } finally {
    if (vault) {
      try {
        await vault.revokeSelf();
        r.revoked = true;
      } catch (e) {
        r.revoked = false;
        core.warning(`Vault token revoke-self failed (it still expires with its TTL): ${(e as Error).message}`);
      }
    }
    await core.summary.addRaw(summaryMarkdown(r), true).write();
    if (r.error) core.setFailed(`vault-transit signer: ${r.error}`);
  }
}
