export const REQUIRED_COMPOSE_SERVICES =
  "fish,sixty,dailyhot,cliproxyapi,sandbox,renderer,browser".split(",");
export const REQUIRED_COMPOSE_NETWORKS = ["default", "sandbox-net"] as const;

const EXPECTED_NETS: Readonly<Record<string, readonly string[]>> = {
  fish: ["default", "sandbox-net"],
  sixty: ["default"],
  dailyhot: ["default"],
  cliproxyapi: ["default"],
  sandbox: ["sandbox-net"],
  renderer: ["sandbox-net"],
  browser: ["default"],
};
const FISH_DEPS = "sixty,dailyhot,cliproxyapi,sandbox,renderer,browser".split(",");
const HARDENED_SERVICES = new Set(["sandbox", "renderer", "browser"]);

interface ParsedSvc {
  networks: string[];
  dependsOn: string[];
  environment: Record<string, string>;
  volumes: string[];
  ports: string[];
  readOnly: boolean;
  capDrop: string[];
  securityOpt: string[];
}

const unq = (v: string): string => {
  const t = v.trim();
  const q = t[0];
  return (q === '"' || q === "'") && t.endsWith(q) ? t.slice(1, -1) : t;
};
const stripComment = (line: string): string => {
  let sq = false;
  let dq = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !dq) sq = !sq;
    else if (ch === '"' && !sq) dq = !dq;
    else if (ch === "#" && !sq && !dq) return line.slice(0, i);
  }
  return line;
};
const flowList = (raw: string): string[] =>
  raw.trim().slice(1, -1).split(",").map(unq).filter(Boolean);
const keyOf = (s: string): string | undefined => /^([a-zA-Z0-9_.-]+):/.exec(s)?.[1];

function parseComposeSubset(yamlText: string) {
  const services = new Map<string, ParsedSvc>();
  const networks = new Map<string, { internal: boolean }>();
  const namedVolumes: string[] = [];
  let top = "";
  let item = "";
  let sub = "";

  for (const rawLine of yamlText.split(/\r?\n/)) {
    const clean = stripComment(rawLine).trimEnd();
    if (!clean.trim()) continue;
    const indent = clean.length - clean.trimStart().length;
    const text = clean.trim();
    const k = keyOf(text);
    if (indent === 0) {
      top = k ?? top;
      item = "";
      sub = "";
    } else if (top === "volumes" && indent === 2 && k) {
      namedVolumes.push(k);
    } else if (top === "networks") {
      if (indent === 2 && k) {
        item = k;
        networks.set(item, { internal: false });
      } else if (item && indent >= 4 && /^internal:\s*true$/i.test(text)) {
        networks.set(item, { internal: true });
      }
    } else if (top === "services") {
      if (indent === 2 && k) {
        item = k;
        services.set(item, {
          networks: [],
          dependsOn: [],
          environment: {},
          volumes: [],
          ports: [],
          readOnly: false,
          capDrop: [],
          securityOpt: [],
        });
        sub = "";
        continue;
      }
      const svc = services.get(item);
      if (!svc) continue;
      if (indent === 4) {
        const m = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(text);
        if (!m?.[1]) continue;
        sub = m[1];
        const val = (m[2] ?? "").trim();
        if (sub === "read_only" && /^true$/i.test(val)) svc.readOnly = true;
        else if (val.startsWith("[") && val.endsWith("]")) {
          const items = flowList(val);
          if (sub === "networks") svc.networks.push(...items);
          else if (sub === "depends_on") svc.dependsOn.push(...items);
          else if (sub === "volumes") svc.volumes.push(...items);
          else if (sub === "ports") svc.ports.push(...items);
          else if (sub === "cap_drop") svc.capDrop.push(...items);
          else if (sub === "security_opt") svc.securityOpt.push(...items);
        }
      } else if (indent > 4) {
        if (sub === "networks" || sub === "depends_on") {
          const dst = sub === "networks" ? svc.networks : svc.dependsOn;
          if (text.startsWith("- ")) dst.push(unq(text.slice(2)));
          else if (indent === 6 && k) dst.push(k);
        } else if (text.startsWith("- ")) {
          const entry = unq(text.slice(2));
          if (sub === "volumes") svc.volumes.push(entry);
          else if (sub === "ports") svc.ports.push(entry);
          else if (sub === "cap_drop") svc.capDrop.push(entry);
          else if (sub === "security_opt") svc.securityOpt.push(entry);
          else if (sub === "environment") {
            const idx = entry.indexOf("=");
            if (idx > 0) svc.environment[entry.slice(0, idx).trim()] = unq(entry.slice(idx + 1));
          }
        } else if (sub === "environment") {
          const idx = text.indexOf(":");
          if (idx > 0) svc.environment[text.slice(0, idx).trim()] = unq(text.slice(idx + 1));
        }
      }
    }
  }
  return { services, networks, namedVolumes };
}

export interface ComposeTopologyValidation {
  ok: boolean;
  errors: string[];
  summary: { services: string[]; networks: string[]; namedVolumes: string[] };
}

const isBind = (spec: string): boolean => {
  const s = spec.split(":")[0] ?? "";
  return s === "." || s === ".." || /^(?:\.\/|\.\.\/|\/|~)/.test(s);
};

export function validateComposeTopology(yamlText: string): ComposeTopologyValidation {
  const { services, networks, namedVolumes } = parseComposeSubset(yamlText);
  const errors: string[] = [];
  const svcNames = [...services.keys()];
  for (const n of REQUIRED_COMPOSE_SERVICES) if (!services.has(n)) errors.push(`缺少服务：${n}`);
  for (const n of svcNames) {
    if (!REQUIRED_COMPOSE_SERVICES.includes(n)) errors.push(`多余服务：${n}`);
  }
  for (const n of REQUIRED_COMPOSE_NETWORKS) if (!networks.has(n)) errors.push(`缺少网络：${n}`);
  if (networks.get("sandbox-net")?.internal === false) {
    errors.push("sandbox-net 必须声明 internal: true");
  }
  if (namedVolumes.length > 0) errors.push(`禁止声明 named volume：${namedVolumes.join(", ")}`);
  for (const [name, svc] of services) {
    const exp = EXPECTED_NETS[name];
    const actual = new Set(svc.networks);
    if (exp && (actual.size !== exp.length || !exp.every((n) => actual.has(n)))) {
      errors.push(`服务 ${name} 网络应为 [${exp.join(", ")}]`);
    }
    if (svc.environment.TZ !== "Asia/Shanghai") errors.push(`服务 ${name} 缺少 TZ=Asia/Shanghai`);
    if (svc.ports.length > 0) errors.push(`服务 ${name} 禁止暴露宿主端口 ports`);
    for (const v of svc.volumes) if (!isBind(v)) errors.push(`服务 ${name} 非 bind mount：${v}`);
    if (name === "renderer" && svc.volumes.length > 0) {
      errors.push("服务 renderer 必须零宿主卷挂载");
    }
    if (name === "browser") {
      for (const v of svc.volumes) {
        if (v !== "./var/browser-profiles:/profiles") {
          errors.push(`服务 browser 挂载路径不在白名单：${v}`);
        }
      }
    }
    if (HARDENED_SERVICES.has(name)) {
      if (!svc.readOnly) errors.push(`服务 ${name} 必须开启 read_only: true`);
      if (!svc.capDrop.some((c) => c.toUpperCase() === "ALL")) {
        errors.push(`服务 ${name} 必须声明 cap_drop: [ALL]`);
      }
      if (!svc.securityOpt.includes("no-new-privileges:true")) {
        errors.push(`服务 ${name} 必须声明 no-new-privileges:true`);
      }
    }
  }
  const fish = services.get("fish");
  if (fish) {
    if (!fish.environment.NO_PROXY) errors.push("服务 fish 缺少 NO_PROXY");
    const deps = new Set(fish.dependsOn);
    for (const d of FISH_DEPS) if (!deps.has(d)) errors.push(`服务 fish depends_on 缺少 ${d}`);
  }
  return {
    ok: errors.length === 0,
    errors,
    summary: { services: svcNames, networks: [...networks.keys()], namedVolumes },
  };
}
