import fs from "node:fs";
import path from "node:path";
import { makeProbeResult, makeTargetResult, makeViolation } from "../kernel/contracts.mjs";
import { stripCommentsAndStrings } from "../kernel/strip_lexer.mjs";

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isInsideRepo(repoRootReal, targetReal) {
  const rel = path.relative(repoRootReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function listAppTsFiles(appDir, rootDir, out = []) {
  if (!fs.existsSync(appDir)) return out;
  for (const entry of fs.readdirSync(appDir, { withFileTypes: true })) {
    const full = path.join(appDir, entry.name);
    if (entry.isDirectory()) {
      listAppTsFiles(full, rootDir, out);
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(path.relative(rootDir, full).replace(/\\/g, "/"));
    }
  }
  return out;
}

export const manifest = {
  id: "slot_06_yugang_integrity",
  lane: "gate",
  budgetMs: 2500,
  description:
    "Verify Yugang persona completeness, config/compose sidecar consistency, and anti-stub wiring debt ratchet",
  selftestFile: "referee/selftest/test_slot_06_yugang_integrity.test.mjs",
};

function stripCommentsPreserveStrings(source) {
  const n = source.length;
  const out = new Array(n);
  let i = 0;
  let mode = "code";
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (mode === "line") {
      out[i] = ch === "\n" ? "\n" : " ";
      if (ch === "\n") mode = "code";
      i += 1;
    } else if (mode === "block") {
      out[i] = ch === "\n" ? "\n" : " ";
      if (ch === "*" && next === "/") {
        out[i + 1] = " ";
        i += 2;
        mode = "code";
      } else {
        i += 1;
      }
    } else if (mode === "single" || mode === "double" || mode === "template") {
      const q = mode === "single" ? "'" : mode === "double" ? '"' : "`";
      out[i] = ch;
      if (ch === "\\" && i + 1 < n) {
        out[i + 1] = source[i + 1];
        i += 2;
      } else {
        if (ch === q) mode = "code";
        i += 1;
      }
    } else if (ch === "/" && next === "/") {
      out[i] = " ";
      out[i + 1] = " ";
      mode = "line";
      i += 2;
    } else if (ch === "/" && next === "*") {
      out[i] = " ";
      out[i + 1] = " ";
      mode = "block";
      i += 2;
    } else if (ch === "'") {
      out[i] = ch;
      mode = "single";
      i += 1;
    } else if (ch === '"') {
      out[i] = ch;
      mode = "double";
      i += 1;
    } else if (ch === "`") {
      out[i] = ch;
      mode = "template";
      i += 1;
    } else {
      out[i] = ch;
      i += 1;
    }
  }
  return out.join("");
}

function lineOfIndex(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function checkPersonas(repoRoot, cfg, violations) {
  const required = Array.isArray(cfg.required_personas) ? cfg.required_personas : [];
  const defaultPersona = typeof cfg.default_persona === "string" ? cfg.default_persona : "默认";
  for (const name of required) {
    const dirRel = `personas/${name}`;
    const dirAbs = path.join(repoRoot, dirRel);
    if (!fs.existsSync(dirAbs) || !fs.statSync(dirAbs).isDirectory()) {
      violations.push(
        makeViolation({
          ruleId: "persona-incomplete",
          severity: "L0",
          file: dirRel,
          message: `required persona directory missing: ${dirRel}`,
          fixHint: `Restore persona directory ${dirRel} with required markdown files.`,
        }),
      );
      continue;
    }
    const files = ["persona.md", "group.md", "engage.md"];
    if (name !== defaultPersona) files.push("lore.md");
    for (const f of files) {
      const fRel = `${dirRel}/${f}`;
      const fAbs = path.join(repoRoot, fRel);
      if (!fs.existsSync(fAbs) || !fs.statSync(fAbs).isFile()) {
        violations.push(
          makeViolation({
            ruleId: "persona-incomplete",
            severity: "L0",
            file: fRel,
            message: `missing required persona file: ${fRel}`,
            fixHint: `Create non-empty ${fRel}.`,
          }),
        );
        continue;
      }
      const content = fs.readFileSync(fAbs, "utf8");
      if (content.trim().length === 0) {
        violations.push(
          makeViolation({
            ruleId: "persona-incomplete",
            severity: "L0",
            file: fRel,
            message: `required persona file is empty: ${fRel}`,
            fixHint: `Populate ${fRel} with valid persona content.`,
          }),
        );
      }
    }
  }
  return required.length;
}

function checkConfigAndCompose(repoRoot, cfg, violations) {
  const configFiles = Array.isArray(cfg.required_config_files) ? cfg.required_config_files : [];
  for (const rel of configFiles) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      violations.push(
        makeViolation({
          ruleId: "config-file-invalid",
          severity: "L0",
          file: rel,
          message: `required config file missing: ${rel}`,
          fixHint: `Restore ${rel}.`,
        }),
      );
      continue;
    }
    const raw = fs.readFileSync(abs, "utf8");
    if (raw.trim().length === 0) {
      violations.push(
        makeViolation({
          ruleId: "config-file-invalid",
          severity: "L0",
          file: rel,
          message: `required config file is empty: ${rel}`,
          fixHint: `Populate ${rel}.`,
        }),
      );
      continue;
    }
    if (rel.endsWith(".json")) {
      try {
        JSON.parse(raw);
      } catch (err) {
        violations.push(
          makeViolation({
            ruleId: "config-file-invalid",
            severity: "L0",
            file: rel,
            message: `invalid JSON in ${rel}: ${err.message}`,
            fixHint: `Fix JSON syntax in ${rel}.`,
          }),
        );
      }
    }
  }

  const composeRel = typeof cfg.compose_file === "string" ? cfg.compose_file : "compose.yaml";
  const composeAbs = path.join(repoRoot, composeRel);
  let dockerfilesChecked = 0;
  if (!fs.existsSync(composeAbs) || !fs.statSync(composeAbs).isFile()) {
    violations.push(
      makeViolation({
        ruleId: "compose-missing",
        severity: "L0",
        file: composeRel,
        message: `missing compose topology file: ${composeRel}`,
        fixHint: `Restore ${composeRel} at repository root.`,
      }),
    );
  } else {
    const repoRootReal = fs.realpathSync(repoRoot);
    const lines = fs.readFileSync(composeAbs, "utf8").split(/\r?\n/);
    let buildIndent = null;
    let currentContext = ".";
    for (let i = 0; i < lines.length; i += 1) {
      const noComment = lines[i].replace(/#.*$/, "");
      if (noComment.trim().length === 0) continue;
      const indent = noComment.match(/^(\s*)/)[1].length;
      if (buildIndent !== null && indent <= buildIndent) {
        buildIndent = null;
        currentContext = ".";
      }
      if (/^\s*build:\s*$/.test(noComment)) {
        buildIndent = indent;
        currentContext = ".";
        continue;
      }
      if (buildIndent !== null && indent > buildIndent) {
        const ctxMatch = noComment.match(/^\s*context:\s*(.+?)\s*$/);
        if (ctxMatch) {
          currentContext = ctxMatch[1].replace(/^['"]|['"]$/g, "").trim() || ".";
          continue;
        }
      }
      const m = noComment.match(/^\s*dockerfile:\s*(.+?)\s*$/);
      if (!m) continue;
      const dfRel = m[1].replace(/^['"]|['"]$/g, "").trim();
      if (!dfRel) continue;
      dockerfilesChecked += 1;
      const dfAbs = path.resolve(repoRoot, currentContext, dfRel);
      if (!fs.existsSync(dfAbs) || !fs.statSync(dfAbs).isFile()) {
        violations.push(
          makeViolation({
            ruleId: "compose-dockerfile-missing",
            severity: "L0",
            file: composeRel,
            line: i + 1,
            message: `dockerfile referenced in ${composeRel} does not exist: ${path.join(currentContext, dfRel)}`,
            fixHint: `Create ${path.join(currentContext, dfRel)} or update the build context/dockerfile path in ${composeRel}.`,
          }),
        );
        continue;
      }
      const dfReal = fs.realpathSync(dfAbs);
      if (!isInsideRepo(repoRootReal, dfReal)) {
        violations.push(
          makeViolation({
            ruleId: "compose-dockerfile-missing",
            severity: "L0",
            file: composeRel,
            line: i + 1,
            message: `dockerfile referenced in ${composeRel} escapes repository root: ${path.join(currentContext, dfRel)}`,
            fixHint: `Keep build context and dockerfile paths inside the repository root.`,
          }),
        );
      }
    }
    const minDockerfiles = typeof cfg.min_compose_dockerfiles === "number" ? cfg.min_compose_dockerfiles : 0;
    if (dockerfilesChecked < minDockerfiles) {
      violations.push(
        makeViolation({
          ruleId: "compose-dockerfiles-missing",
          severity: "L0",
          file: composeRel,
          message: `expected at least ${minDockerfiles} dockerfile entries in ${composeRel}, found ${dockerfilesChecked}`,
          fixHint: `Restore all sidecar service build definitions in ${composeRel}.`,
        }),
      );
    }
  }

  return { configFilesChecked: configFiles.length, dockerfilesChecked };
}

function scanWiringDebt(repoRoot, cfg, violations) {
  const debts = [];
  const appFiles = listAppTsFiles(path.join(repoRoot, "src/app"), repoRoot).sort();

  for (const rel of appFiles) {
    const raw = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    const noComments = stripCommentsPreserveStrings(raw);
    const stripped = stripCommentsAndStrings(raw);
    let m;

    const inlineEmptyRe = /parameters:\s*\{\s*type:\s*["']object["']\s*\}/g;
    while ((m = inlineEmptyRe.exec(noComments)) !== null) {
      debts.push({
        ruleId: "wiring-debt-empty-schema",
        file: rel,
        line: lineOfIndex(noComments, m.index),
        message: `empty tool parameter schema (${m[0]})`,
        fixHint: "Define explicit JSON Schema properties and required fields for each tool.",
      });
    }

    const emptyAliases = new Set();
    const aliasEmptyRe = /\bconst\s+([A-Za-z0-9_$]+)\s*=\s*\{\s*type:\s*["']object["']\s*\}/g;
    while ((m = aliasEmptyRe.exec(noComments)) !== null) {
      emptyAliases.add(m[1]);
    }
    for (const ident of emptyAliases) {
      const useRe = new RegExp(`\\bparameters:\\s*${escapeRegExp(ident)}\\b`, "g");
      while ((m = useRe.exec(noComments)) !== null) {
        debts.push({
          ruleId: "wiring-debt-empty-schema",
          file: rel,
          line: lineOfIndex(noComments, m.index),
          message: `aliased empty tool parameter schema (${m[0]})`,
          fixHint: "Replace the shared empty object schema with explicit per-tool properties.",
        });
      }
    }

    const stubReactionRe = /sendReaction:\s*async\s*\(\)\s*=>\s*undefined/g;
    while ((m = stubReactionRe.exec(stripped)) !== null) {
      debts.push({
        ruleId: "wiring-debt-stub-callback",
        file: rel,
        line: lineOfIndex(stripped, m.index),
        message: `stubbed sendReaction callback (${m[0]})`,
        fixHint: "Wire sendReaction to the live OneBot adapter action.",
      });
    }

    const stubMembersRe = /getGroupMembers:\s*async\s*\(\)\s*=>\s*null/g;
    while ((m = stubMembersRe.exec(stripped)) !== null) {
      debts.push({
        ruleId: "wiring-debt-stub-callback",
        file: rel,
        line: lineOfIndex(stripped, m.index),
        message: `stubbed getGroupMembers callback (${m[0]})`,
        fixHint: "Wire getGroupMembers to the live OneBot adapter action.",
      });
    }

    const fakeSuccessRe = /\b(?:scheduled|accepted|queued):\s*true\b/g;
    while ((m = fakeSuccessRe.exec(stripped)) !== null) {
      debts.push({
        ruleId: "wiring-debt-fake-success",
        file: rel,
        line: lineOfIndex(stripped, m.index),
        message: `placeholder success return (${m[0]})`,
        fixHint: "Dispatch the real sidecar/runner operation instead of returning a stub success flag.",
      });
    }
  }

  for (const item of debts) {
    violations.push(
      makeViolation({
        ruleId: item.ruleId,
        severity: "L1",
        file: item.file,
        line: item.line,
        message: item.message,
        fixHint: item.fixHint,
      }),
    );
  }

  const maxDebt = typeof cfg.max_wiring_debt === "number" ? cfg.max_wiring_debt : null;
  if (maxDebt !== null && debts.length > maxDebt) {
    violations.push(
      makeViolation({
        ruleId: "wiring-debt-increased",
        severity: "L0",
        file: "src/app/runtime_ext.ts",
        message: `wiring debt count ${debts.length} exceeds ratchet baseline max_wiring_debt=${maxDebt}`,
        fixHint: "Remove newly introduced empty tool schemas or placeholder success returns.",
      }),
    );
  }

  return { wiringDebtCount: debts.length, maxWiringDebt: maxDebt };
}

export async function probeEnvironment(ctx) {
  const hasPersonas = fs.existsSync(path.join(ctx.repoRoot, "personas"));
  const composeRel = ctx.archConfig?.yugang?.compose_file || "compose.yaml";
  const hasCompose = fs.existsSync(path.join(ctx.repoRoot, composeRel));
  const hasCfg = Boolean(ctx.archConfig?.yugang && typeof ctx.archConfig.yugang === "object");
  const ok = hasPersonas && hasCompose && hasCfg;
  return makeProbeResult({
    id: manifest.id,
    status: ok ? "ok" : "fail",
    detail: `personas=${hasPersonas} compose=${hasCompose} yugang_cfg=${hasCfg}`,
    fixHint: ok ? undefined : "Ensure personas/, compose.yaml, and spec/architecture.json yugang config exist.",
  });
}

export async function run(ctx) {
  const startedAt = performance.now();
  const { repoRoot, archConfig = {} } = ctx;
  const cfg = archConfig.yugang || {};
  const violations = [];

  const personasChecked = checkPersonas(repoRoot, cfg, violations);
  const { configFilesChecked, dockerfilesChecked } = checkConfigAndCompose(repoRoot, cfg, violations);
  const { wiringDebtCount, maxWiringDebt } = scanWiringDebt(repoRoot, cfg, violations);

  const l0Count = violations.filter((v) => v.severity === "L0").length;
  const ok = l0Count === 0;
  const firstL0 = violations.find((v) => v.severity === "L0") || violations[0];
  return makeTargetResult({
    id: manifest.id,
    lane: manifest.lane,
    ok,
    durationMs: Math.round(performance.now() - startedAt),
    executed: true,
    firstErrorLine: ok ? undefined : firstL0?.message,
    fixHint: ok ? undefined : firstL0?.fixHint,
    rawOutput:
      violations.length === 0
        ? "Yugang integrity checks passed with 0 wiring debt."
        : violations
            .map((v) => `[${v.severity}] ${v.ruleId} ${v.file || ""}${v.line ? `:${v.line}` : ""}: ${v.message}`)
            .join("\n"),
    violations,
    meta: {
      personasChecked,
      configFilesChecked,
      dockerfilesChecked,
      wiringDebtCount,
      maxWiringDebt,
    },
  });
}
