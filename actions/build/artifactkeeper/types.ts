// Minimal shapes of what actions/github-script injects, plus the Artifact Keeper shapes this action reads.
// Type-only (erased at load time): no npm dependency; Node 24 strips these annotations natively.
export interface Core {
  getInput(name: string): string;
  setOutput(name: string, value: string | number): void;
  setFailed(message: string): void;
  setSecret(value: string): void;
  addPath(dir: string): void;
  info(message: string): void;
  notice(message: string): void;
  warning(message: string): void;
  error(message: string): void;
  summary: { addRaw(text: string, addEOL?: boolean): { write(): Promise<unknown> } };
}
export interface ExecOutput { exitCode: number; stdout: string; stderr: string }
export interface ExecOptions {
  input?: Buffer;
  silent?: boolean;
  ignoreReturnCode?: boolean;
  cwd?: string;
  env?: Record<string, string>;
}
export interface Exec {
  exec(cmd: string, args?: string[], opts?: ExecOptions): Promise<number>;
  getExecOutput(cmd: string, args?: string[], opts?: ExecOptions): Promise<ExecOutput>;
}
export interface Ctx {
  core: Core;
  exec: Exec;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  github: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  context: any;
}

// One unit = one file: <root>/internal/<name>.json or <root>/customers/<domain>.json.
export type Scope = "internal" | "customers";
export interface Unit { scope: Scope; unit: string; file: string }

// A repository as `ak admin config export` writes it (artifact-keeper backend v1.13.2
// services/config_document.rs ConfigRepository), plus two fields of ours that are stripped before Keeper sees them.
export interface Repository {
  key: string;
  name?: string;
  format: string;
  repo_type: string;
  upstream_url?: string | null;
  members?: { key: string; priority?: number }[];
  /** ours: the key this repository had before a rename (ops dispatch); never sent to Keeper */
  renamed_from?: string;
  /** ours: "legacy" exempts a key that predates the naming rule (warning, not error); never sent to Keeper */
  naming?: "legacy";
  [field: string]: unknown;
}
export interface UnitFile { schema_version: number; repositories: Repository[] }

// What `ak --format json admin config plan` prints (server ConfigPlan, v1.13.2).
export interface ConfigPlan {
  create: string[];
  update: { key: string; changes: string[] }[];
  unchanged: string[];
  not_in_document: string[];
  missing_secrets: string[];
  errors: string[];
  applicable: boolean;
  applied?: boolean;
}
