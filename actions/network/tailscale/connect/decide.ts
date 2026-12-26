// 🌐 tailscale/connect — the decisions every tailnet join used to repeat inline: which credential (the OAuth client,
// or the secretless OIDC federated identity), the v4 `--accept-routes` default, a reachability check, and a run
// summary of what was chosen and why. Never reads or prints a secret: the steps get booleans ("was it given?").
//
// auto:      federated when a federated client id (or oauth-client-id) + audience are given AND the run is not a
//            pull_request / pull_request_target (the federated identity admits refs/heads/* only); else oauth when
//            oauth-client-id + oauth-secret are given; else fail, naming what is missing.
// oauth:     needs oauth-client-id + oauth-secret.
// federated: needs a client id + audience, and not a pull_request run.

export type Mode = "oauth" | "federated";
export interface Given { mode: string; clientId: boolean; federatedClientId: boolean; secret: boolean; audience: boolean; event: string }
export type Decision = { mode: Mode; reason: string } | { error: string };

export const PR_EVENTS = ["pull_request", "pull_request_target"];

export function decide(g: Given): Decision {
  const isPR = PR_EVENTS.includes(g.event);
  const fedId = g.federatedClientId || g.clientId;
  const oauthOk = g.clientId && g.secret;
  const fedOk = fedId && g.audience;
  const missingOauth = [!g.clientId && "oauth-client-id", !g.secret && "oauth-secret"].filter(Boolean).join(" + ");
  const missingFed = [!fedId && "federated-client-id (or oauth-client-id)", !g.audience && "audience"].filter(Boolean).join(" + ");
  const prNote = `a ${g.event} run cannot use the federated identity (it admits refs/heads/* only)`;
  switch (g.mode || "auto") {
    case "oauth":
      return oauthOk ? { mode: "oauth", reason: "mode: oauth was requested" } : { error: `mode oauth needs ${missingOauth}` };
    case "federated":
      if (!fedOk) return { error: `mode federated needs ${missingFed}` };
      if (isPR) return { error: `mode federated: ${prNote}; pass oauth-client-id + oauth-secret and mode auto (or oauth)` };
      return { mode: "federated", reason: "mode: federated was requested" };
    case "auto":
      if (fedOk && !isPR) return { mode: "federated", reason: `a client id + audience were given and a ${g.event || "non-PR"} run may use the federated identity (no secret)` };
      if (oauthOk) return { mode: "oauth", reason: fedOk ? `${prNote}; the OAuth client works on every event` : "the OAuth client id + secret were given (no federated audience)" };
      return {
        error: isPR
          ? `cannot join the tailnet: ${prNote}, and the OAuth client is incomplete (missing ${missingOauth})`
          : `cannot join the tailnet: pass oauth-client-id + oauth-secret, or a federated client id + audience (missing: ${[missingOauth && `OAuth: ${missingOauth}`, missingFed && `federated: ${missingFed}`].filter(Boolean).join("; ")})`,
      };
    default:
      return { error: `mode must be auto, oauth or federated (got ${JSON.stringify(g.mode)})` };
  }
}

/** tailscale/github-action v4 adds --accept-routes itself; a second copy makes `tailscale up` fail. */
export function argsWarning(args: string): string {
  return /(^|\s)--accept-routes(\s|=|$)/.test(args)
    ? "args holds --accept-routes: tailscale/github-action v4 already adds it, and a second copy makes `tailscale up` fail (\"flag provided multiple times\"). Remove it."
    : "";
}

export const hostsOf = (s: string): string[] => s.split(/[\s,]+/).map((h) => h.trim()).filter(Boolean);

export interface PingResult { host: string; ok: boolean; attempts: number }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ExecLike = { getExecOutput(cmd: string, args: string[], opts: any): Promise<{ exitCode: number; stdout: string; stderr: string }> };

/** `tailscale ping` each host until it answers (a new peer is eventually consistent). */
export async function pingAll(exec: ExecLike, hosts: string[], attempts = 6, waitMs = 5000, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<PingResult[]> {
  const out: PingResult[] = [];
  for (const host of hosts) {
    let ok = false;
    let n = 0;
    while (!ok && n < attempts) {
      n++;
      const r = await exec.getExecOutput("tailscale", ["ping", "--c", "1", "--timeout", "5s", host], { ignoreReturnCode: true, silent: true });
      ok = r.exitCode === 0;
      if (!ok && n < attempts) await sleep(waitMs);
    }
    out.push({ host, ok, attempts: n });
  }
  return out;
}

export interface SummaryFacts { mode: string; reason: string; error: string; tags: string; outcome: string; pings: PingResult[]; hostname?: string; ips?: string[] }

export function summaryMarkdown(f: SummaryFacts): string {
  const joined = f.outcome === "success";
  const rows: [string, string][] = [
    ["Outcome", f.error ? `❌ not joined — ${f.error}` : joined ? "✅ joined" : `❌ ${f.outcome || "not run"}`],
  ];
  if (f.mode) rows.push(["Mode", f.mode === "federated" ? "🔑 federated identity (GitHub OIDC token exchange — no secret)" : "🔐 OAuth client"]);
  if (f.reason) rows.push(["Why", f.reason]);
  if (f.tags) rows.push(["Tags", f.tags.split(",").map((t) => `\`${t.trim()}\``).join(", ")]);
  if (f.hostname) rows.push(["Node", f.hostname]);
  if (f.ips?.length) rows.push(["Tailnet IPs", f.ips.join(", ")]);
  for (const p of f.pings) rows.push([`Ping \`${p.host}\``, p.ok ? `✅ (attempt ${p.attempts})` : `❌ no answer after ${p.attempts} attempts`]);
  return ["## 🌐 tailnet connect", "", "| | |", "|---|---|", ...rows.map(([k, v]) => `| ${k} | ${v.replace(/\|/g, "\\|")} |`), ""].join("\n");
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Ctx = { core: any; exec: any };

/** Step: decide. */
export async function decideStep({ core }: Ctx): Promise<void> {
  const env = process.env;
  const d = decide({
    mode: env.MODE_IN || "auto",
    clientId: env.CLIENT_ID_SET === "true",
    federatedClientId: env.FEDERATED_CLIENT_ID_SET === "true",
    secret: env.SECRET_SET === "true",
    audience: env.AUDIENCE_SET === "true",
    event: env.EVENT || "",
  });
  const w = argsWarning(env.ARGS || "");
  if (w) core.warning(w);
  if ("error" in d) {
    core.setOutput("error", d.error);
    return core.setFailed(d.error);
  }
  core.info(`tailnet: ${d.mode} — ${d.reason}`);
  core.setOutput("mode", d.mode);
  core.setOutput("reason", d.reason);
}

/** Step: ping. */
export async function pingStep({ core, exec }: Ctx): Promise<void> {
  const res = await pingAll(exec, hostsOf(process.env.PING || ""));
  core.setOutput("results", JSON.stringify(res));
  const bad = res.filter((r) => !r.ok);
  if (bad.length) core.setFailed(`no answer from ${bad.map((b) => b.host).join(", ")} over the tailnet`);
}

/** Step: summary (always). */
export default async function summaryStep({ core, exec }: Ctx): Promise<void> {
  const env = process.env;
  let hostname: string | undefined;
  let ips: string[] | undefined;
  try {
    const r = await exec.getExecOutput("tailscale", ["status", "--json"], { silent: true, ignoreReturnCode: true });
    if (r.exitCode === 0) {
      const self = JSON.parse(r.stdout)?.Self ?? {};
      hostname = self.HostName || self.DNSName || undefined;
      ips = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : undefined;
    }
  } catch { /* the CLI is absent when no join ran */ }
  let pings: PingResult[] = [];
  try { pings = JSON.parse(env.PINGS || "[]"); } catch { /* no ping step */ }
  const outcome = env.OAUTH_OUTCOME === "success" || env.FEDERATED_OUTCOME === "success" ? "success"
    : [env.OAUTH_OUTCOME, env.FEDERATED_OUTCOME].find((o) => o && o !== "skipped") || "";
  await core.summary.addRaw(summaryMarkdown({ mode: env.MODE || "", reason: env.REASON || "", error: env.ERROR || "", tags: env.TAGS || "", outcome, pings, hostname, ips }), true).write();
}
