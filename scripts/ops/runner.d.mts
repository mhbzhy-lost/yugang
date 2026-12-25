export interface HealthTarget {
  name: string;
  url: string;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type ExecutorFn = (
  cmd: string,
  args: string[],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv },
) => Partial<ExecResult> | number | Promise<Partial<ExecResult> | number>;

export interface StepResult {
  name: string;
  cmd: string;
  args: string[];
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  dryRun: boolean;
}

export interface RunnerResult {
  ok: boolean;
  exitCode: number;
  failedStep?: string;
  recoveryHint?: string;
  steps: StepResult[];
  commands: string[];
  dryRun: boolean;
}

export interface HealthProbeResult {
  name: string;
  url: string;
  ok: boolean;
  status: number | null;
  error?: string;
  skipped: boolean;
}

export interface OpsStatusResult extends RunnerResult {
  psOutput: string;
  health: HealthProbeResult[];
}

export interface CommonOpsOptions {
  dryRun?: boolean;
  executor?: ExecutorFn;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  logger?: (line: string) => void;
}

export interface DeployOptions extends CommonOpsOptions {
  skipPull?: boolean;
  skipCompact?: boolean;
}

export interface UpOptions extends CommonOpsOptions {
  build?: boolean;
}

export interface OpsStatusOptions extends CommonOpsOptions {
  checkHealth?: boolean;
  healthUrls?: Array<string | { name?: string; url: string }>;
  healthTimeoutMs?: number;
  fetchImpl?: typeof globalThis.fetch;
}

export const DEFAULT_HEALTH_URLS: ReadonlyArray<Readonly<HealthTarget>>;
export function formatCommand(cmd: string, args: readonly string[]): string;
export function defaultExecutor(
  cmd: string,
  args: readonly string[],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv },
): ExecResult;
export function buildDeployPlan(opts?: {
  skipPull?: boolean;
  skipCompact?: boolean;
}): Array<{ name: string; cmd: string; args: string[] }>;
export function runDeploy(opts?: DeployOptions): Promise<RunnerResult>;
export function runUp(opts?: UpOptions): Promise<RunnerResult>;
export function runDown(opts?: CommonOpsOptions): Promise<RunnerResult>;
export function runOpsStatus(opts?: OpsStatusOptions): Promise<OpsStatusResult>;
