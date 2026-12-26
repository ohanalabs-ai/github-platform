// Minimal shapes of what actions/github-script injects, plus the Artifact Keeper shapes this product reads.
// Type-only (erased at load time): no npm dependency; Node 24 strips these annotations natively.
export interface Core {
  setOutput(name: string, value: string | number): void;
  setFailed(message: string): void;
  setSecret(value: string): void;
  info(message: string): void;
  notice(message: string): void;
  warning(message: string): void;
  error(message: string): void;
  summary: { addRaw(text: string, addEOL?: boolean): { write(): Promise<unknown> } };
}
export interface Ctx {
  core: Core;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  exec: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  github: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  context: any;
}

// One unit = one file: <root>/internal/<format>.yaml or <root>/customers/<domain>.yaml (.yml accepted).
export type Scope = "internal" | "customers";
export interface Unit { scope: Scope; unit: string; file: string }

// A repository as `ak admin config export` writes it (artifact-keeper backend v1.13.2
// services/config_document.rs ConfigRepository, deny_unknown_fields), plus two fields of ours that are stripped
// before Keeper sees them.
export interface Repository {
  key: string;
  name: string;
  format: string;
  repo_type: string;
  visibility: string;
  upstream_url?: string | null;
  members?: { key: string; priority?: number }[];
  /** ours: the key this repository had before a rename (ops dispatch); never sent to Keeper */
  renamed_from?: string;
  /** ours: "legacy" exempts a key that predates the naming rule (warning, not error); never sent to Keeper */
  naming?: "legacy";
  [field: string]: unknown;
}
export interface UnitFile { schema_version: number; exported_at?: string; producer?: string; repositories: Repository[] }

// What `ak --format json admin config plan` prints (server ConfigPlan, v1.13.2). `update[].changes` are field
// names only; the values come from `ak admin config export`.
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

/** One unit's plan, as the plan job writes it to <out-dir>/<scope>__<unit>.json and the changes job reads it. */
export interface UnitResult {
  unit: Unit;
  /** live (Keeper planned it) or fixtures (the self-test's offline plan) */
  source: "live" | "fixtures";
  plan: ConfigPlan | null;
  exit_code: number;
  has_work: boolean;
  applicable: boolean;
  error: string;
  /** the desired repositories (the unit's import document) */
  desired: Record<string, unknown>[];
  /** the current values of the repositories the plan updates, by key (from the export); null when not read */
  current: Record<string, Record<string, unknown>> | null;
}
