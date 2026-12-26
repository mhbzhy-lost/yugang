/**
 * L2 harness self-integrity verifier CLI.
 * Verifies L1 micro-kernel LOC/imports, spec/kernel.lock, and ast-grep rule tests.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXIT_FAIL,
  EXIT_PASS,
  KERNEL_MAX_LOC,
  type ArchitectureSpec,
  type Violation,
} from "./kernel/contracts.ts";
import { checkKernelLock, computeKernelHashes } from "./kernel/guard.ts";
import { stripJsCommentsAndStrings } from "./kernel/lexer.ts";

export interface VerifyHarnessOptions {
  repoRoot: string;
  relock?: boolean;
  requireAstGrepConfig?: boolean;
  env?: NodeJS.ProcessEnv;
}

const STATIC_IMPORT_EXPORT_RE = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\w{},*$]*?\s+from\s+)?["']([^"']+)["']/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*(?:["']([^"']+)["']|([^)]+))\s*\)/g;
const REQUIRE_RE = /\brequire\s*\(\s*(?:["']([^"']+)["']|([^)]+))\s*\)/g;
const GET_BUILTIN_RE = /\bprocess\.getBuiltinModule\s*\(\s*(?:["']([^"']+)["']|([^)]+))\s*\)/g;

function isAllowedKernelImport(target: string): boolean {
  if (target.startsWith("node:")) return true;
  return target.startsWith("./") && !target.includes("..") && target.endsWith(".ts");
}

function checkKernelSources(repoRoot: string, spec: ArchitectureSpec): Violation[] {
  const kernelDir = join(repoRoot, spec.kernel.dir);
  const violations: Violation[] = [];
  if (!existsSync(kernelDir)) {
    violations.push({
      severity: "L0",
      slotId: "verify-harness",
      rule: "kernel-dir-missing",
      file: spec.kernel.dir,
      line: 1,
      message: "kernel directory does not exist",
    });
    return violations;
  }

  const maxLoc = spec.kernel.max_loc_per_file || KERNEL_MAX_LOC;
  for (const name of readdirSync(kernelDir).sort()) {
    if (!name.endsWith(".ts")) continue;
    const rel = `${spec.kernel.dir}/${name}`;
    const raw = readFileSync(join(kernelDir, name), "utf8");
    const lines = raw.split("\n").length;
    if (lines > maxLoc) {
      violations.push({
        severity: "L0",
        slotId: "verify-harness",
        rule: "kernel-max-loc",
        file: rel,
        line: 1,
        message: `kernel file has ${lines} lines > max ${maxLoc}`,
        fixHint: "split or tighten kernel module to stay within 350 LOC",
      });
    }
    const clean = stripJsCommentsAndStrings(raw);
    const checkSpec = (start: number, end: number, label: string) => {
      const rawSlice = raw.slice(start, end);
      const sm = rawSlice.match(/["']([^"']+)["']/);
      const target = sm ? sm[1]! : "";
      if (!target || !isAllowedKernelImport(target)) {
        violations.push({
          severity: "L0",
          slotId: "verify-harness",
          rule: "kernel-illegal-import",
          file: rel,
          line: raw.slice(0, start).split("\n").length,
          message: `illegal ${label} "${target || rawSlice.trim()}" in L1 micro-kernel`,
          fixHint: "kernel may only import node:* builtins or sibling ./*.ts files",
        });
      }
    };

    // Match static import/export specifiers using clean-line offsets to skip comments/strings
    const cleanLines = clean.split("\n");
    const rawLines = raw.split("\n");
    for (let li = 0; li < cleanLines.length; li += 1) {
      const cl = cleanLines[li]!;
      const rl = rawLines[li] ?? "";
      if (/\b(?:import|export)\b/.test(cl)) {
        STATIC_IMPORT_EXPORT_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = STATIC_IMPORT_EXPORT_RE.exec(rl)) !== null) {
          const target = m[1]!;
          if (!isAllowedKernelImport(target)) {
            violations.push({
              severity: "L0",
              slotId: "verify-harness",
              rule: "kernel-illegal-import",
              file: rel,
              line: li + 1,
              message: `illegal import "${target}" in L1 micro-kernel`,
              fixHint: "kernel may only import node:* builtins or sibling ./*.ts files",
            });
          }
        }
      }
    }
    for (const [re, label] of [
      [DYNAMIC_IMPORT_RE, "dynamic import"],
      [REQUIRE_RE, "require"],
      [GET_BUILTIN_RE, "getBuiltinModule"],
    ] as const) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(clean)) !== null) {
        checkSpec(m.index, m.index + m[0].length, label);
      }
    }
  }
  return violations;
}

export function verifyHarnessIntegrity(opts: VerifyHarnessOptions): {
  ok: boolean;
  violations: Violation[];
} {
  const env = opts.env ?? process.env;
  const specPath = join(opts.repoRoot, "spec", "architecture.json");
  if (!existsSync(specPath)) {
    return {
      ok: false,
      violations: [
        {
          severity: "L0",
          slotId: "verify-harness",
          rule: "spec-missing",
          file: "spec/architecture.json",
          line: 1,
          message: "architecture spec is missing",
        },
      ],
    };
  }
  const spec = JSON.parse(readFileSync(specPath, "utf8")) as ArchitectureSpec;
  const violations: Violation[] = [];

  violations.push(...checkKernelSources(opts.repoRoot, spec));

  if (opts.relock) {
    if (env[spec.kernel.override_env] !== "1") {
      violations.push({
        severity: "L0",
        slotId: "verify-harness",
        rule: "relock-unauthorized",
        file: spec.kernel.lock_file,
        line: 1,
        message: `--relock requires ${spec.kernel.override_env}=1`,
        fixHint: `re-run with ${spec.kernel.override_env}=1`,
      });
    } else {
      const lockPath = join(opts.repoRoot, spec.kernel.lock_file);
      mkdirSync(dirname(lockPath), { recursive: true });
      const hashes = computeKernelHashes(opts.repoRoot, spec.kernel.dir);
      writeFileSync(lockPath, `${JSON.stringify(hashes, null, 2)}\n`, "utf8");
    }
  } else {
    const lockRes = checkKernelLock({ repoRoot: opts.repoRoot, spec, env });
    violations.push(...lockRes.violations);
  }

  const requireSg = opts.requireAstGrepConfig ?? true;
  if (requireSg) {
    const sgPath = join(opts.repoRoot, "sgconfig.yml");
    if (!existsSync(sgPath)) {
      violations.push({
        severity: "L0",
        slotId: "verify-harness",
        rule: "sgconfig-missing",
        file: "sgconfig.yml",
        line: 1,
        message: "sgconfig.yml is missing",
        fixHint: "create sgconfig.yml pointing to rules/ and rules/tests/",
      });
    } else {
      try {
        execFileSync(env.AST_GREP_BIN || "ast-grep", ["test"], {
          cwd: opts.repoRoot,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        violations.push({
          severity: "L0",
          slotId: "verify-harness",
          rule: "ast-grep-test-fail",
          file: "sgconfig.yml",
          line: 1,
          message: err instanceof Error ? err.message.split("\n")[0] ?? "ast-grep test failed" : String(err),
          fixHint: "run `ast-grep test` to inspect failing rule tests",
        });
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

function main(): void {
  const args = process.argv.slice(2);
  const relock = args.includes("--relock");
  const repoRoot = process.cwd();
  const res = verifyHarnessIntegrity({ repoRoot, relock, requireAstGrepConfig: true });
  if (res.ok) {
    console.log(`[VERIFY-HARNESS] PASS${relock ? " (relocked)" : ""}`);
    process.exit(EXIT_PASS);
  }
  console.log(`[VERIFY-HARNESS] FAIL (${res.violations.length} violation(s))`);
  for (const v of res.violations) {
    console.log(`[${v.severity}:${v.rule}] ${v.file}:${v.line}: ${v.message}`);
    if (v.fixHint) console.log(`  fix_hint: ${v.fixHint}`);
  }
  process.exit(EXIT_FAIL);
}

const isMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) main();
