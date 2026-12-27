/**
 * L3 shared async subprocess runner: non-blocking spawn so scheduler workers truly overlap.
 */
import { spawn } from "node:child_process";

export interface ProcResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** Spawn failure (e.g. ENOENT) or output overflow (code ENOBUF); null when the process ran to exit. */
  error: NodeJS.ErrnoException | null;
}

export interface ProcOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Default 16 MiB; on overflow the child is killed and `error.code = "ENOBUF"`. */
  maxBuffer?: number;
}

export function runProc(cmd: string, args: readonly string[], opts: ProcOptions = {}): Promise<ProcResult> {
  const maxBuffer = opts.maxBuffer ?? 16 * 1024 * 1024;
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ status: null, signal: null, stdout: "", stderr: "", error: err as NodeJS.ErrnoException });
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let total = 0;
    let overflow = false;
    let error: NodeJS.ErrnoException | null = null;
    const collect = (bucket: Buffer[], data: Buffer): void => {
      bucket.push(data);
      total += data.length;
      if (total > maxBuffer && !overflow) {
        overflow = true;
        child.kill();
      }
    };
    // stdio is fixed to pipes above, so both streams are non-null.
    child.stdout!.on("data", (d: Buffer) => collect(stdout, d));
    child.stderr!.on("data", (d: Buffer) => collect(stderr, d));
    child.on("error", (err: NodeJS.ErrnoException) => {
      error = err;
    });
    child.on("close", (status, signal) => {
      // Spawn failures surface a negative errno as `status`; normalize to null so callers branch on `error`.
      const exitStatus = error ? null : status;
      if (!error && overflow) error = Object.assign(new Error(`output exceeded maxBuffer ${maxBuffer} bytes`), { code: "ENOBUF" });
      resolve({
        status: exitStatus,
        signal,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        error,
      });
    });
  });
}
