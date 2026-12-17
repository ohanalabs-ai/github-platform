// 🐳 compose-phase / plan — turns the `phases` input of docker-compose-test.yaml into the job matrix.
// Pure helpers (parsePhases, substitutePhase, parseEnvLines) + a default export for actions/github-script.
//
// env: PHASES (space/comma/newline separated compose service names)
// outputs: matrix (JSON `{"phase":[…]}`), phases (the normalized, space-separated list)
const PHASE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export function parsePhases(text: string): string[] {
  const out: string[] = [];
  for (const p of (text || "").split(/[\s,]+/)) {
    if (!p) continue;
    if (!PHASE_RE.test(p)) throw new Error(`invalid phase name '${p}' (a compose service name: letters, digits, '_', '.', '-')`);
    if (!out.includes(p)) out.push(p);
  }
  if (!out.length) throw new Error("`phases` is empty — name at least one compose service (e.g. `lint test`)");
  return out;
}

// `{phase}` in report paths ("build/reports/{phase}/junit*.xml") becomes the phase's service name.
export function substitutePhase(paths: string, phase: string): string {
  return (paths || "").split("{phase}").join(phase);
}

// One KEY=VALUE per line; blank lines and #-comments skipped. NON-SECRET values only (they are echoed by name).
export function parseEnvLines(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const raw of (text || "").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    const key = i > 0 ? line.slice(0, i).trim() : "";
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`invalid env line '${line.slice(0, 40)}' (want KEY=VALUE)`);
    env[key] = line.slice(i + 1);
  }
  return env;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default async function run({ core }: { core: any }): Promise<void> {
  try {
    const phases = parsePhases(process.env.PHASES || "");
    core.setOutput("matrix", JSON.stringify({ phase: phases }));
    core.setOutput("phases", phases.join(" "));
    await core.summary.addRaw(`## 📋 docker compose test — plan\n\n${phases.map((p) => `- 🐳 \`${p}\``).join("\n")}\n`, true).write();
  } catch (err) {
    await core.summary.addRaw(`## 📋 docker compose test — plan — ❌ failure\n\n${(err as Error).message}\n`, true).write();
    core.setFailed((err as Error).message);
  }
}
