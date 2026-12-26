/**
 * Dual-protocol PreToolUse protected-zone guard (AGY + Claude Code).
 * - AGY payload (`toolCall`): blocks with exit 0 + stdout JSON {"decision":"deny","reason":"..."}
 * - Claude Code payload (`tool_name`/`tool_input`): blocks with exit 2 + stderr
 * - Read-only tools are always allowed.
 * - Uses payload.cwd when present, checks BOTH lexical and realpath (including dangling symlinks),
 *   and refuses empty target extraction on write tools (fail-closed).
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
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

const DEFAULT_KERNEL_DIR = "scripts/referee/kernel";
const DEFAULT_KERNEL_OVERRIDE_ENV = "YUGANG_ALLOW_KERNEL_EDIT";
const DEFAULT_PROTECTED_OVERRIDE_ENV = "YUGANG_ALLOW_PROTECTED_EDIT";
const DEFAULT_CI_APPROVED_ENV = "YUGANG_CI_PROTECTED_APPROVED";
const DEFAULT_CI_ENV_VARS = ["CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE"];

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
        re += norm[i + 2] === "/" ? (i += 2, "(?:.*/)?") : (i += 1, ".*");
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ".+^${}()|[]\\".includes(ch) ? `\\${ch}` : ch;
    }
  }
  return new RegExp(`${re}$`);
}

function matchGlob(relPath, pattern) {
  return globToRegExp(pattern).test(normRel(relPath).toLowerCase());
}

function realpathWithMissingTail(targetPath, depth = 0) {
  if (depth > 20) return resolve(targetPath);
  const abs = resolve(targetPath);
  // Check whether the path itself is a symlink (even a dangling one!)
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) {
      const linkTarget = readlinkSync(abs);
      const next = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(abs), linkTarget);
      return realpathWithMissingTail(next, depth + 1);
    }
    return realpathSync.native(abs);
  } catch {
    // Missing leaf: walk upward to nearest existing entry (including dangling symlink)
  }
  let cur = abs;
  const tail = [];
  while (true) {
    let existsOrLink = false;
    try {
      const st = lstatSync(cur);
      existsOrLink = true;
      if (st.isSymbolicLink()) {
        const linkTarget = readlinkSync(cur);
        const next = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(cur), linkTarget);
        const resolvedBase = realpathWithMissingTail(next, depth + 1);
        return tail.length > 0 ? join(resolvedBase, ...tail) : resolvedBase;
      }
    } catch {
      existsOrLink = false;
    }
    if (existsOrLink) {
      const baseReal = existsSync(cur) ? realpathSync.native(cur) : cur;
      return tail.length > 0 ? join(baseReal, ...tail) : baseReal;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(basename(cur));
    cur = parent;
  }
  return tail.length > 0 ? join(cur, ...tail) : cur;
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
  return existsSync(startDir) ? realpathSync.native(startDir) : resolve(startDir);
}

function readJsonSafe(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function loadTrustedConfig(repoRoot) {
  const workSpec = readJsonSafe(join(repoRoot, "spec/architecture.json")) ?? {};
  let baseSpec = null;
  for (const ref of ["origin/main", "main"]) {
    try {
      const mb = execFileSync("git", ["merge-base", "HEAD", ref], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (mb) {
        const raw = execFileSync("git", ["show", `${mb}:spec/architecture.json`], {
          cwd: repoRoot,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        });
        baseSpec = JSON.parse(raw);
        break;
      }
    } catch {
      continue;
    }
  }
  // Never let dirty worktree spec weaken control fields; trust merge-base or immutable defaults.
  const control = baseSpec ?? {};
  const globs = new Set([
    ...IMMUTABLE_PROTECTED_GLOBS,
    ...(baseSpec?.protected_zone?.protected_globs ?? []),
    ...(workSpec?.protected_zone?.protected_globs ?? []),
  ]);
  return {
    globs: Array.from(globs),
    kernelDir: control.kernel?.dir ?? DEFAULT_KERNEL_DIR,
    kernelOverrideEnv: control.kernel?.override_env ?? DEFAULT_KERNEL_OVERRIDE_ENV,
    protectedOverrideEnv: control.protected_zone?.override_env ?? DEFAULT_PROTECTED_OVERRIDE_ENV,
    ciApprovedEnv: control.protected_zone?.ci_approved_env ?? DEFAULT_CI_APPROVED_ENV,
    ciEnvVars: control.protected_zone?.ci_env_vars ?? DEFAULT_CI_ENV_VARS,
  };
}

function isCiEnv(ciEnvVars, env) {
  return ciEnvVars.some((k) => {
    const v = env[k];
    return v !== undefined && v !== "" && v !== "0" && v !== "false";
  });
}

function extractPatchPaths(patchText) {
  const out = [];
  if (typeof patchText !== "string") return out;
  const re = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm;
  let m;
  while ((m = re.exec(patchText)) !== null) {
    const p = m[1].trim();
    if (p) out.push(p);
  }
  return out;
}

function extractTargetPaths(payload, isAgy) {
  const raw = [];
  if (isAgy) {
    const args = payload.toolCall?.args ?? {};
    for (const k of ["Path", "path", "file_path", "filePath", "TargetFile"]) {
      if (typeof args[k] === "string" && args[k].trim()) raw.push(args[k]);
    }
    if (typeof args.patch === "string") raw.push(...extractPatchPaths(args.patch));
    if (typeof args.Patch === "string") raw.push(...extractPatchPaths(args.Patch));
    if (Array.isArray(args.edits)) {
      for (const e of args.edits) {
        if (typeof e?.file_path === "string" && e.file_path.trim()) raw.push(e.file_path);
        if (typeof e?.Path === "string" && e.Path.trim()) raw.push(e.Path);
      }
    }
  } else {
    const input = payload.tool_input ?? {};
    for (const k of ["file_path", "path", "notebook_path", "filePath"]) {
      if (typeof input[k] === "string" && input[k].trim()) raw.push(input[k]);
    }
    if (Array.isArray(input.edits)) {
      for (const e of input.edits) {
        if (typeof e?.file_path === "string" && e.file_path.trim()) raw.push(e.file_path);
      }
    }
    if (typeof input.patch === "string") raw.push(...extractPatchPaths(input.patch));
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
  const looksAgy = rawInput.includes('"toolCall"');
  respondDeny(looksAgy, "protected-zone-guard: malformed JSON payload");
}

const isAgy = typeof payload?.toolCall === "object" && payload.toolCall !== null;
const toolName = isAgy ? String(payload.toolCall?.name ?? "") : String(payload?.tool_name ?? "");
const isWriteTool = isAgy ? AGY_WRITE_TOOLS.has(toolName) : CLAUDE_WRITE_TOOLS.has(toolName);

if (!isWriteTool) {
  respondAllow(isAgy);
}

const targets = extractTargetPaths(payload, isAgy);
if (targets.length === 0) {
  respondDeny(isAgy, `Blocked write tool "${toolName}": could not extract any target file path (fail-closed).`);
}

const baseCwd = typeof payload?.cwd === "string" && payload.cwd.trim() ? payload.cwd : process.cwd();
const repoRoot = findRepoRoot(baseCwd);
const cfg = loadTrustedConfig(repoRoot);
const inCi = isCiEnv(cfg.ciEnvVars, process.env);
const kernelPrefix = `${normRel(cfg.kernelDir).toLowerCase()}/`;

function checkOneCandidate(rel) {
  if (!rel || rel.startsWith("..")) return null;
  const relLower = rel.toLowerCase();
  if (relLower.startsWith(kernelPrefix)) {
    const allowed = inCi
      ? process.env[cfg.ciApprovedEnv] === "1"
      : process.env[cfg.kernelOverrideEnv] === "1";
    if (!allowed) {
      return `Blocked write to L1 micro-kernel file "${rel}". Set ${cfg.kernelOverrideEnv}=1 (local) or ${cfg.ciApprovedEnv}=1 (trusted CI) to modify.`;
    }
    return null;
  }
  if (cfg.globs.some((g) => matchGlob(rel, g))) {
    const allowed = inCi
      ? process.env[cfg.ciApprovedEnv] === "1"
      : process.env[cfg.protectedOverrideEnv] === "1";
    if (!allowed) {
      return `Blocked write to protected zone file "${rel}". Set ${cfg.protectedOverrideEnv}=1 (local) or ${cfg.ciApprovedEnv}=1 (trusted CI) to modify.`;
    }
  }
  return null;
}

for (const rawTarget of targets) {
  const abs = isAbsolute(rawTarget) ? resolve(rawTarget) : resolve(baseCwd, rawTarget);
  const lexicalRel = normRel(relative(repoRoot, abs));
  const realRel = normRel(relative(repoRoot, realpathWithMissingTail(abs)));
  const err = checkOneCandidate(lexicalRel) ?? checkOneCandidate(realRel);
  if (err) respondDeny(isAgy, err);
}

respondAllow(isAgy);
