/**
 * L3 slot 02: declarative architecture contracts.
 * Checks AGENTS.md size/headings/dead links, compose.yaml rules,
 * layer DAG + cycle freedom, file LOC ratchet, and .env.example sync.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import type { ArchitectureSpec, SlotContext, SlotResult, SlotRunner, Violation } from "../kernel/contracts.ts";
import { stripJsCommentsAndStrings } from "../kernel/lexer.ts";

function normRel(p: string): string {
  return p.split(sep).join("/").replace(/^\.\//, "");
}

function walkTsFiles(root: string, dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) walkTsFiles(root, full, out);
    else if (ent.isFile() && ent.name.endsWith(".ts")) out.push(normRel(relative(root, full)));
  }
}

function checkAgentsDoc(repoRoot: string, spec: ArchitectureSpec): Violation[] {
  const violations: Violation[] = [];
  const docRel = spec.docs.agents_file;
  const docPath = join(repoRoot, docRel);
  if (!existsSync(docPath)) {
    return [{
      severity: "L0",
      slotId: "02-arch-contracts",
      rule: "agents-missing",
      file: docRel,
      line: 1,
      message: `${docRel} is missing`,
    }];
  }
  const buf = readFileSync(docPath);
  if (buf.length > spec.docs.agents_max_bytes) {
    violations.push({
      severity: "L0",
      slotId: "02-arch-contracts",
      rule: "agents-max-bytes",
      file: docRel,
      line: 1,
      message: `${docRel} size ${buf.length} bytes > max ${spec.docs.agents_max_bytes}`,
      fixHint: "trim AGENTS.md or move detail docs into docs/",
    });
  }
  const text = buf.toString("utf8");
  for (const heading of spec.docs.required_headings) {
    if (!text.includes(heading)) {
      violations.push({
        severity: "L0",
        slotId: "02-arch-contracts",
        rule: "agents-missing-heading",
        file: docRel,
        line: 1,
        message: `missing required heading "${heading}"`,
        fixHint: `restore section heading "${heading}" in ${docRel}`,
      });
    }
  }

  // Check backticked paths anchored to tracked prefixes / root files
  const lines = text.split("\n");
  const codeRe = /`([^`\n]+)`/g;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    codeRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = codeRe.exec(line)) !== null) {
      const raw = m[1]!.trim();
      if (!raw || /\s/.test(raw)) continue;
      if (/[<>*{…$]/.test(raw)) continue;
      if (raw.startsWith("http://") || raw.startsWith("https://")) continue;
      if (raw.startsWith("./var/") || raw.startsWith("var/")) continue;
      if (raw.startsWith(".env") || raw.startsWith("config/")) continue;
      const clean = raw.replace(/:\d+(?:-\d+)?$/, "").replace(/\/$/, "");
      const isRootFile = spec.docs.tracked_root_files.includes(clean);
      const isTrackedPrefix = spec.docs.tracked_path_prefixes.some((p) => clean.startsWith(p));
      if (!isRootFile && !isTrackedPrefix) continue;
      if (!existsSync(join(repoRoot, clean))) {
        violations.push({
          severity: "L0",
          slotId: "02-arch-contracts",
          rule: "agents-dead-link",
          file: docRel,
          line: i + 1,
          message: `referenced path does not exist: ${clean}`,
          fixHint: `update or remove dead reference \`${clean}\` in ${docRel}`,
        });
      }
    }
  }
  return violations;
}

function checkCompose(repoRoot: string, spec: ArchitectureSpec): Violation[] {
  const violations: Violation[] = [];
  const rel = spec.compose.file;
  const full = join(repoRoot, rel);
  if (!existsSync(full)) return violations;
  const rawLines = readFileSync(full, "utf8").split("\n");

  let inServices = false;
  let currentService = "";
  const fishEnvKeys = new Set<string>();
  let inFishEnv = false;

  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i]!;
    const stripped = raw.replace(/#.*$/, "");
    if (!stripped.trim()) continue;

    if (spec.compose.forbid_top_level_volumes && /^volumes\s*:/.test(stripped)) {
      violations.push({
        severity: "L0",
        slotId: "02-arch-contracts",
        rule: "compose-top-level-volumes",
        file: rel,
        line: i + 1,
        message: "top-level named volumes section is forbidden (use bind mounts)",
        fixHint: "replace named volumes with explicit bind mount paths",
      });
    }

    if (/^services\s*:/.test(stripped)) {
      inServices = true;
      currentService = "";
      inFishEnv = false;
      continue;
    }
    if (/^\S/.test(stripped)) {
      inServices = false;
      currentService = "";
      inFishEnv = false;
      continue;
    }
    if (!inServices) continue;

    const svcMatch = stripped.match(/^  ([a-zA-Z0-9_-]+)\s*:/);
    if (svcMatch) {
      currentService = svcMatch[1]!;
      inFishEnv = false;
      continue;
    }

    const imgMatch = stripped.match(/^\s+image:\s*["']?([^"'\s]+)["']?/);
    if (imgMatch) {
      const img = imgMatch[1]!;
      if (!spec.compose.local_build_images.includes(img) && !img.includes("@sha256:")) {
        violations.push({
          severity: "L0",
          slotId: "02-arch-contracts",
          rule: "compose-image-unpinned",
          file: rel,
          line: i + 1,
          message: `external image must be pinned with @sha256: digest (${img})`,
          fixHint: "pin image digest as <image>@sha256:<digest>",
        });
      }
    }

    if (currentService === "fish") {
      if (/^    environment\s*:/.test(stripped)) {
        inFishEnv = true;
        continue;
      }
      if (/^    [a-zA-Z0-9_-]+\s*:/.test(stripped)) {
        inFishEnv = false;
        continue;
      }
      if (inFishEnv) {
        const listEnv = stripped.match(/^\s+-\s*([A-Z][A-Z0-9_]*)=/);
        const mapEnv = stripped.match(/^\s+([A-Z][A-Z0-9_]*)\s*:/);
        if (listEnv) fishEnvKeys.add(listEnv[1]!);
        else if (mapEnv) fishEnvKeys.add(mapEnv[1]!);
      }
    }
  }

  if (spec.compose.fish_required_env_keys.length > 0 && rawLines.some((l) => /^  fish\s*:/.test(l))) {
    for (const key of spec.compose.fish_required_env_keys) {
      if (!fishEnvKeys.has(key)) {
        violations.push({
          severity: "L0",
          slotId: "02-arch-contracts",
          rule: "compose-missing-env",
          file: rel,
          line: 1,
          message: `fish service missing required environment key ${key}`,
          fixHint: `add ${key} under services.fish.environment in ${rel}`,
        });
      }
    }
  }
  return violations;
}

const REL_IMPORT_CLEAN_RE = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?(?=\s)|import\s*\(/g;

function layerIndexOf(relFile: string, order: readonly string[]): number {
  for (let i = 0; i < order.length; i += 1) {
    const prefix = order[i]!.endsWith("/") ? order[i]! : `${order[i]!}/`;
    if (relFile.startsWith(prefix)) return i;
  }
  return -1;
}

function checkLayersAndCycles(repoRoot: string, spec: ArchitectureSpec): Violation[] {
  const violations: Violation[] = [];
  const order = spec.layers.order;
  if (order.length === 0 && spec.layers.forbid_cycles_in.length === 0) return violations;

  const files: string[] = [];
  walkTsFiles(repoRoot, join(repoRoot, "src"), files);
  const graph = new Map<string, string[]>();

  for (const rel of files.sort()) {
    const srcLayer = layerIndexOf(rel, order);
    const inCycleScope = spec.layers.forbid_cycles_in.some((p) => rel.startsWith(`${p}/`));
    if (srcLayer < 0 && !inCycleScope) continue;

    const abs = join(repoRoot, rel);
    const raw = readFileSync(abs, "utf8");
    const clean = stripJsCommentsAndStrings(raw);
    const deps: string[] = [];
    // Match import/export keywords on comment-stripped text, then read the literal specifier at the exact same offset in raw
    const importStmtRe = /\b(?:import|export)\b[^;\n]*(?:\n[^;\n]*){0,12}?;/g;
    importStmtRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = importStmtRe.exec(clean)) !== null) {
      const rawSlice = raw.slice(m.index, m.index + m[0].length);
      const specMatch = rawSlice.match(/(?:\bfrom\s+|import\s*\(\s*|^\s*import\s+)["'](\.[^"']+)["']/);
      const specPath = specMatch ? specMatch[1]! : "";
      if (!specPath) continue;
      const lineNum = clean.slice(0, m.index).split("\n").length;
      let resolved = normRel(relative(repoRoot, normalize(resolve(dirname(abs), specPath))));
      if (!existsSync(join(repoRoot, resolved)) && existsSync(join(repoRoot, `${resolved}.ts`))) {
        resolved = `${resolved}.ts`;
      }
      const dstLayer = layerIndexOf(resolved, order);
      if (srcLayer >= 0 && dstLayer >= 0 && dstLayer > srcLayer) {
        violations.push({
          severity: "L0",
          slotId: "02-arch-contracts",
          rule: "layer-order",
          file: rel,
          line: lineNum,
          message: `layer violation: ${order[srcLayer]} must not import ${order[dstLayer]} (${resolved})`,
          fixHint: "invert dependency or move shared type to lower layer",
        });
      }
      if (inCycleScope && existsSync(join(repoRoot, resolved))) {
        deps.push(resolved);
      }
    }
    void REL_IMPORT_CLEAN_RE;
    if (inCycleScope) graph.set(rel, deps);
  }

  // DFS cycle detection within forbid_cycles_in
  const state = new Map<string, 1 | 2>(); // 1=visiting, 2=done
  const reported = new Set<string>();
  const stack: string[] = [];

  function dfs(node: string): void {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      if (!graph.has(next)) continue;
      const st = state.get(next);
      if (st === 1) {
        const start = stack.indexOf(next);
        const cycle = [...stack.slice(start), next];
        const key = [...cycle].sort().join("->");
        if (!reported.has(key)) {
          reported.add(key);
          violations.push({
            severity: "L0",
            slotId: "02-arch-contracts",
            rule: "layer-cycle",
            file: node,
            line: 1,
            message: `import cycle detected: ${cycle.join(" -> ")}`,
            fixHint: "break circular dependency by extracting shared types or helper",
          });
        }
      } else if (!st) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  }

  for (const node of Array.from(graph.keys()).sort()) {
    if (!state.get(node)) dfs(node);
  }
  return violations;
}

function checkLocRatchet(repoRoot: string, spec: ArchitectureSpec): Violation[] {
  const violations: Violation[] = [];
  const files: string[] = [];
  walkTsFiles(repoRoot, join(repoRoot, spec.loc_ratchet.scan_dir), files);
  for (const rel of files.sort()) {
    const lines = readFileSync(join(repoRoot, rel), "utf8").split("\n").length;
    const limit = spec.loc_ratchet.overrides[rel] ?? spec.loc_ratchet.default_max_loc;
    if (lines > limit) {
      violations.push({
        severity: "L0",
        slotId: "02-arch-contracts",
        rule: "loc-ratchet",
        file: rel,
        line: 1,
        message: `file has ${lines} lines > ratchet limit ${limit}`,
        fixHint: "decompose module rather than growing file past its LOC limit",
      });
    }
  }
  return violations;
}

function checkEnvSync(repoRoot: string, spec: ArchitectureSpec): Violation[] {
  const violations: Violation[] = [];
  const exPath = join(repoRoot, spec.env_sync.env_example);
  if (!existsSync(exPath)) return violations;

  const documented = new Set<string>();
  for (const line of readFileSync(exPath, "utf8").split("\n")) {
    const m = line.match(/^#?\s*([A-Z][A-Z0-9_]*)=/);
    if (m) documented.add(m[1]!);
  }
  const allowed = new Set<string>(spec.env_sync.allowed_undocumented);
  const envRe = /\bprocess\.env(?:\.([A-Z][A-Z0-9_]*)|\[["']([A-Z][A-Z0-9_]*)["']\])/g;

  const files: string[] = [];
  walkTsFiles(repoRoot, join(repoRoot, spec.env_sync.scan_dir), files);
  const reported = new Set<string>();
  for (const rel of files.sort()) {
    const cleanLines = stripJsCommentsAndStrings(readFileSync(join(repoRoot, rel), "utf8")).split("\n");
    for (let i = 0; i < cleanLines.length; i += 1) {
      const line = cleanLines[i]!;
      envRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = envRe.exec(line)) !== null) {
        const key = m[1] ?? m[2] ?? "";
        if (!key || documented.has(key) || allowed.has(key) || reported.has(key)) continue;
        reported.add(key);
        violations.push({
          severity: "L0",
          slotId: "02-arch-contracts",
          rule: "env-undocumented",
          file: rel,
          line: i + 1,
          message: `environment variable ${key} is not documented in ${spec.env_sync.env_example}`,
          fixHint: `add ${key}= entry to ${spec.env_sync.env_example}`,
        });
      }
    }
  }
  return violations;
}

export const slotArchContracts: SlotRunner = {
  manifest: {
    id: "02-arch-contracts",
    lanes: ["fast", "gate"],
    budgetMs: 1500,
    cacheable: true,
  },
  run(ctx: SlotContext): SlotResult {
    const started = performance.now();
    const violations = [
      ...checkAgentsDoc(ctx.repoRoot, ctx.spec),
      ...checkCompose(ctx.repoRoot, ctx.spec),
      ...checkLayersAndCycles(ctx.repoRoot, ctx.spec),
      ...checkLocRatchet(ctx.repoRoot, ctx.spec),
      ...checkEnvSync(ctx.repoRoot, ctx.spec),
    ];
    const ok = !violations.some((v) => v.severity === "L0");
    return {
      slotId: "02-arch-contracts",
      ok,
      durationMs: Math.round(performance.now() - started),
      targetsPassed: ok ? 5 : Math.max(0, 5 - new Set(violations.map((v) => v.rule)).size),
      targetsTotal: 5,
      skippedCount: 0,
      violations,
      failures: [],
    };
  },
};
