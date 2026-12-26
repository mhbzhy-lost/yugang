/**
 * Dual-protocol PreToolUse protected-zone guard (AGY + Claude Code).
 * - AGY payload (`toolCall`): blocks with exit 0 + stdout JSON {"decision":"deny","reason":"..."}
 * - Claude Code payload (`tool_name`/`tool_input`): blocks with exit 2 + stderr
 * - Read-only tools are always allowed.
 * - Resolves macOS APFS case-folding, `..` traversal, and symlinks via nearest existing ancestor realpathSync.native.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const IMMUTABLE_PROTECTED_GLOBS = [
  "spec/**",
  "rules/**",
  "rules-tests/**",
  "sgconfig.yml",
  "scripts/referee/**",
  "AGENTS.md",
  ".agents/hooks.json",
  ".claude/**",
];

const AGY_WRITE_TOOLS = new Set(["write_file", "edit_file", "apply_patch", "multi_edit"]);
const CLAUDE_WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

function normRel(p) {
  return p.split(sep).join("/").replace(/^\.\//, "");
}

function globToRegExp(pattern) {
  const norm = normRel(pattern).toLowerCase();
  let re = "^";
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i];
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (".+^${}()|[]\\".includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  return new RegExp(`${re}$`);
}

function matchGlob(relPath, pattern) {
  return globToRegExp(pattern).test(normRel(relPath).toLowerCase());
}

function realpathWithMissingTail(targetPath) {
  let cur = resolve(targetPath);
  const tail = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(basename(cur));
    cur = parent;
  }
  const baseReal = existsSync(cur) ? realpathSync.native(cur) : cur;
  return tail.length > 0 ? join(baseReal, ...tail) : baseReal;
}

function findRepoRoot(startDir) {
  try {
    const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: startDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (root) return realpathSync.native(root);
  } catch {
    // fallback
  }
  return realpathSync.native(startDir);
}

function readJsonSafe(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function loadSpecAndProtectedGlobs(repoRoot) {
  const spec = readJsonSafe(join(repoRoot, "spec/architecture.json")) ?? {};
  const globs = new Set([...IMMUTABLE_PROTECTED_GLOBS, ...(spec.protected_zone?.protected_globs ?? [])]);
  try {
    const mb = execFileSync("git", ["merge-base", "HEAD", "main"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (mb) {
      const baseRaw = execFileSync("git", ["show", `${mb}:spec/architecture.json`], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const baseSpec = JSON.parse(baseRaw);
      for (const g of baseSpec.protected_zone?.protected_globs ?? []) globs.add(g);
    }
  } catch {
    // no main branch or merge-base
  }
  return { spec, globs: Array.from(globs) };
}

function isCiEnv(spec, env) {
  const vars = spec.protected_zone?.ci_env_vars ?? ["CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE"];
  return vars.some((k) => {
    const v = env[k];
    return v !== undefined && v !== "" && v !== "0" && v !== "false";
  });
}

function extractTargetPaths(payload, isAgy) {
  const raw = [];
  if (isAgy) {
    const args = payload.toolCall?.args ?? {};
    for (const k of ["Path", "path", "file_path", "filePath", "TargetFile"]) {
      if (typeof args[k] === "string") raw.push(args[k]);
    }
  } else {
    const input = payload.tool_input ?? {};
    for (const k of ["file_path", "path", "notebook_path", "filePath"]) {
      if (typeof input[k] === "string") raw.push(input[k]);
    }
  }
  return raw;
}

function respondAllow(isAgy) {
  if (isAgy) process.stdout.write(`${JSON.stringify({ decision: "allow" })}\n`);
  process.exit(0);
}

function respondDeny(isAgy, reason) {
  if (isAgy) {
    process.stdout.write(`${JSON.stringify({ decision: "deny", reason })}\n`);
    process.exit(0);
  }
  process.stderr.write(`${reason}\n`);
  process.exit(2);
}

let rawInput = "";
try {
  rawInput = readFileSync(0, "utf8");
} catch {
  respondDeny(false, "protected-zone-guard: failed to read stdin");
}

let payload;
try {
  payload = JSON.parse(rawInput);
} catch {
  respondDeny(false, "protected-zone-guard: malformed JSON payload");
}

const isAgy = typeof payload?.toolCall === "object" && payload.toolCall !== null;
const toolName = isAgy ? String(payload.toolCall?.name ?? "") : String(payload?.tool_name ?? "");
const isWriteTool = isAgy ? AGY_WRITE_TOOLS.has(toolName) : CLAUDE_WRITE_TOOLS.has(toolName);

if (!isWriteTool) {
  respondAllow(isAgy);
}

const repoRoot = findRepoRoot(process.cwd());
const { spec, globs } = loadSpecAndProtectedGlobs(repoRoot);
const kernelDir = spec.kernel?.dir ?? "scripts/referee/kernel";
const kernelOverrideEnv = spec.kernel?.override_env ?? "YUGANG_ALLOW_KERNEL_EDIT";
const protectedOverrideEnv = spec.protected_zone?.override_env ?? "YUGANG_ALLOW_PROTECTED_EDIT";
const ciApprovedEnv = spec.protected_zone?.ci_approved_env ?? "YUGANG_CI_PROTECTED_APPROVED";
const inCi = isCiEnv(spec, process.env);

const targets = extractTargetPaths(payload, isAgy);
for (const rawTarget of targets) {
  const abs = isAbsolute(rawTarget) ? rawTarget : resolve(repoRoot, rawTarget);
  const realTarget = realpathWithMissingTail(abs);
  const rel = normRel(relative(repoRoot, realTarget));
  if (rel.startsWith("..")) continue;
  const relLower = rel.toLowerCase();
  const isKernel = relLower.startsWith(`${normRel(kernelDir).toLowerCase()}/`);
  if (isKernel) {
    const allowed = inCi
      ? process.env[ciApprovedEnv] === "1"
      : process.env[kernelOverrideEnv] === "1";
    if (!allowed) {
      respondDeny(
        isAgy,
        `Blocked write to L1 micro-kernel file "${rel}". Set ${kernelOverrideEnv}=1 (local) or ${ciApprovedEnv}=1 (trusted CI) to modify.`,
      );
    }
    continue;
  }
  const hitProtected = globs.some((g) => matchGlob(rel, g));
  if (hitProtected) {
    const allowed = inCi
      ? process.env[ciApprovedEnv] === "1"
      : process.env[protectedOverrideEnv] === "1";
    if (!allowed) {
      respondDeny(
        isAgy,
        `Blocked write to protected zone file "${rel}". Set ${protectedOverrideEnv}=1 (local) or ${ciApprovedEnv}=1 (trusted CI) to modify.`,
      );
    }
  }
}

respondAllow(isAgy);
