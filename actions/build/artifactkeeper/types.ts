// Minimal shapes of what actions/github-script injects. Type-only (erased at load time): no npm dependency; Node 24
// strips these annotations natively.
export interface Core {
  setOutput(name: string, value: string | number): void;
  setFailed(message: string): void;
  setSecret(value: string): void;
  addPath(dir: string): void;
  info(message: string): void;
}
export interface ExecOutput { exitCode: number; stdout: string; stderr: string }
export interface ExecOptions {
  silent?: boolean;
  ignoreReturnCode?: boolean;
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
