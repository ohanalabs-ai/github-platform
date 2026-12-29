// 🔐 Decide whether THIS run may sign with the org's Vault Transit key (pure decision in policy.ts)
// and stage the optional private-CA bundle for Vault. Runs before the tailnet join and the Vault
// login, so a run that must not sign never touches either.
//
// env: EVENT_NAME, REF, SIGNING_REFS, SIGN_PULL_REQUESTS, REPOSITORY, HEAD_REPOSITORY, VAULT_URL, VAULT_ROLE, TRANSIT_KEY, VAULT_CA_CERT (base64 PEM, optional),
//      TLOG (none | public | private; default none), REKOR_URL, REPO_VISIBILITY — the signer's tlog rules
//      (actions/build/signer/vault-transit/policy.ts decideTlog), checked before any Vault login
// outputs: sign (true|false), scope (release|pull-request), reason, ca-file (path of the decoded PEM, or empty)
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { decide, decideTlog } from "./policy.ts";
import type { Ctx } from "./types.ts";

export default async function run({ core }: Ctx): Promise<void> {
  const e = process.env;
  let d;
  try {
    d = decide({
      eventName: e.EVENT_NAME || "", ref: e.REF || "", signingRefs: e.SIGNING_REFS || "",
      vaultUrl: e.VAULT_URL || "", vaultRole: e.VAULT_ROLE || "", transitKey: e.TRANSIT_KEY || "",
      signPullRequests: (e.SIGN_PULL_REQUESTS || "").trim() === "true",
      repository: e.REPOSITORY || "", headRepository: e.HEAD_REPOSITORY || "",
    });
  } catch (err) {
    core.setFailed((err as Error).message);
    return;
  }
  if (d.sign) {
    const t = decideTlog({ tlog: (e.TLOG || "none").trim() || "none", repoVisibility: e.REPO_VISIBILITY || "", rekorUrl: e.REKOR_URL || "" });
    if (!t.ok) {
      core.setOutput("sign", "false");
      core.setOutput("reason", `refused: ${t.reason}`);
      core.setFailed(`refused before the Vault login: ${t.reason}`);
      return;
    }
  }
  let caFile = "";
  const ca = (e.VAULT_CA_CERT || "").trim();
  if (d.sign && ca) {
    const pem = Buffer.from(ca, "base64").toString("utf8");
    if (!pem.includes("-----BEGIN CERTIFICATE-----")) {
      core.setFailed("vault-ca-cert must be a base64-encoded PEM certificate bundle");
      return;
    }
    caFile = join(e.RUNNER_TEMP || "/tmp", "vault-ca.pem");
    writeFileSync(caFile, pem);
  }
  core.setOutput("sign", String(d.sign));
  core.setOutput("scope", d.scope);
  core.setOutput("reason", d.reason);
  core.setOutput("ca-file", caFile);
  if (d.sign) core.info(`🔐 will sign with transit key ${e.TRANSIT_KEY} (${d.reason})`);
  else core.notice(`🔐 not signing: ${d.reason}`);
}
