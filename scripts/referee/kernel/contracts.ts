/**
 * L1 frozen micro-kernel contracts.
 * Pure types and constants with zero repository-specific business literals.
 */

export const MAX_STDOUT_LINES = 50;
export const MAX_FIELD_CHARS = 200;
export const KERNEL_MAX_LOC = 350;

export const EXIT_PASS = 0;
export const EXIT_FAIL = 1;
export const EXIT_HARNESS_ERROR = 2;

export type Lane = "fast" | "gate";
export type Severity = "L0" | "L1";

export interface Violation {
  severity: Severity;
  slotId: string;
  rule: string;
  file: string;
  line: number;
  message: string;
  fixHint?: string;
}

export interface TargetFailure {
  name: string;
  firstErrorLine: string;
}

export interface TargetResult {
  name: string;
  ok: boolean;
  durationMs: number;
  firstErrorLine?: string;
}

export interface SlotResult {
  slotId: string;
  ok: boolean;
  durationMs: number;
  targetsPassed: number;
  targetsTotal: number;
  skippedCount: number;
  violations: Violation[];
  failures: TargetFailure[];
  repro?: string;
  rawLogPath?: string;
  cached?: boolean;
}

export interface SlotManifest {
  id: string;
  lanes: readonly Lane[];
  budgetMs: number;
  cacheable?: boolean;
}

export interface SlotContext {
  repoRoot: string;
  spec: ArchitectureSpec;
  changedFiles: readonly string[];
  logDir: string;
  baseRef: string | null;
  onMainHead: boolean;
  env: NodeJS.ProcessEnv;
}

export interface SlotRunner {
  manifest: SlotManifest;
  run: (ctx: SlotContext) => Promise<SlotResult> | SlotResult;
}

export interface SloConfig {
  slo_window_runs: number;
  verify_fast_max_ms: number;
  verify_gate_max_ms: number;
  max_stdout_lines: number;
  max_conditional_skips: number;
}

export interface KernelConfig {
  dir: string;
  lock_file: string;
  max_loc_per_file: number;
  override_env: string;
}

export interface ProtectedZoneConfig {
  override_env: string;
  ci_approved_env: string;
  ci_env_vars: string[];
  protected_globs: string[];
}

export interface AntiCheatConfig {
  test_globs: string[];
  assertion_delta_globs?: string[];
  hard_skip_patterns: string[];
  assertion_regex: string;
}

export interface DocsConfig {
  agents_file: string;
  agents_max_bytes: number;
  required_headings: string[];
  tracked_path_prefixes: string[];
  tracked_root_files: string[];
}

export interface LayersConfig {
  order: string[];
  forbid_cycles_in: string[];
}

export interface LocRatchetConfig {
  default_max_loc: number;
  scan_dir: string;
  overrides: Record<string, number>;
}

export interface TypecheckConfig {
  strict_tsconfig: string;
  ratchet_include: string[];
  full_strict_error_baseline: number;
}

export interface ComposeConfig {
  file: string;
  local_build_images: string[];
  forbid_top_level_volumes: boolean;
  fish_required_env_keys: string[];
}

export interface EnvSyncConfig {
  env_example: string;
  scan_dir: string;
  allowed_undocumented: string[];
}

export interface ArchitectureSpec {
  schema_version: number;
  slo: SloConfig;
  kernel: KernelConfig;
  protected_zone: ProtectedZoneConfig;
  anti_cheat: AntiCheatConfig;
  docs: DocsConfig;
  layers: LayersConfig;
  loc_ratchet: LocRatchetConfig;
  typecheck: TypecheckConfig;
  compose: ComposeConfig;
  env_sync: EnvSyncConfig;
  fast_test_core_contracts: string[];
}

export interface TelemetrySlotRecord {
  slotId: string;
  ok: boolean;
  durationMs: number;
  cached: boolean;
}

export interface TelemetryRecord {
  ts: string;
  lane: Lane;
  ok: boolean;
  durationMs: number;
  stdoutLines: number;
  targetsPassed: number;
  targetsTotal: number;
  skippedCount: number;
  overrideActive: boolean;
  slots: TelemetrySlotRecord[];
}
