// ▶️ Run one `ak` command against a Keeper instance. The command is a JSON array of arguments (any `ak` command),
// never a shell string, so nothing is interpolated by a shell. The URL and token reach `ak` through its own
// environment (AK_INSTANCE, AK_TOKEN); the token is masked and never printed.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import type { Ctx } from "./types.ts";

export function parseArgs(raw: string): string[] {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new Error(`args must be a JSON array of strings, e.g. ["admin","config","plan","doc.json"] (got ${raw.slice(0, 80)})`);
  }
  if (!Array.isArray(v) || !v.length || !v.every((a) => typeof a === "string")) throw new Error("args must be a non-empty JSON array of strings");
  return v as string[];
}

/** The environment `ak` runs with: never prompts, the given format, the instance and token from inputs. */
export function akEnv(base: Record<string, string | undefined>, url: string, token: string, format: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !k.startsWith("INPUT_")) env[k] = v;
  env.AK_NO_INPUT = "1";
  env.AK_COLOR = "never";
  if (format) env.AK_FORMAT = format;
  if (url) env.AK_INSTANCE = url;
  if (token) env.AK_TOKEN = token;
  return env;
}

export default async function run({ core, exec }: Ctx): Promise<void> {
  const url = process.env.AK_URL || "";
  const token = process.env.AK_TOKEN_IN || "";
  if (token) core.setSecret(token);
  let args: string[];
  try {
    args = parseArgs(process.env.AK_ARGS || "");
  } catch (e) {
    return core.setFailed((e as Error).message);
  }
  const out = process.env.OUTPUT_FILE || join(process.env.RUNNER_TEMP || tmpdir(), `ak-${Date.now()}.out`);
  mkdirSync(dirname(out), { recursive: true });
  core.info(`ak ${args.join(" ")}${url ? `  (instance ${url})` : ""}`);
  const r = await exec.getExecOutput("ak", args, { env: akEnv(process.env, url, token, process.env.AK_FORMAT_IN || "json"), ignoreReturnCode: true, silent: true });
  writeFileSync(out, r.stdout);
  if (r.stderr.trim()) core.info(r.stderr.trim());
  core.setOutput("exit-code", r.exitCode);
  core.setOutput("output-file", out);
  if (r.exitCode !== 0 && process.env.ALLOW_FAILURE !== "true") core.setFailed(`ak ${args.slice(0, 3).join(" ")} exited ${r.exitCode}`);
}
