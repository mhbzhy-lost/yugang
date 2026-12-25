import { DEFAULT_FISH_CONFIG, type FishConfig, validateFishConfig } from "../domain/fish_config.ts";
import type { Logger } from "../domain/ports.ts";

export type ConfigSource = "file" | "default";

export interface ConfigLoaderOptions {
  readonly configPath: string;
  readonly readFile: (filePath: string) => string | null;
  readonly getMtimeMs: (filePath: string) => number | null;
  readonly logger: Logger;
}

function cloneDefaultConfig(): FishConfig {
  return JSON.parse(JSON.stringify(DEFAULT_FISH_CONFIG)) as FishConfig;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class HotConfigManager {
  private readonly configPath: string;
  private readonly readFile: (filePath: string) => string | null;
  private readonly getMtimeMs: (filePath: string) => number | null;
  private readonly logger: Logger;
  private currentConfig: FishConfig;
  private source: ConfigSource = "default";
  private lastMtimeMs: number | null = null;
  private initialized = false;

  constructor(options: ConfigLoaderOptions) {
    this.configPath = options.configPath;
    this.readFile = options.readFile;
    this.getMtimeMs = options.getMtimeMs;
    this.logger = options.logger;
    this.currentConfig = cloneDefaultConfig();
  }

  init(): FishConfig {
    if (this.initialized) return this.getConfig();
    this.initialized = true;
    const mtime = this.getMtimeMs(this.configPath);
    if (mtime === null) {
      this.currentConfig = cloneDefaultConfig();
      this.source = "default";
      this.lastMtimeMs = null;
      this.logger.info("[鱼缸] 配置来源 内置默认");
      return this.currentConfig;
    }

    const raw = this.readFile(this.configPath);
    if (raw === null) {
      this.currentConfig = cloneDefaultConfig();
      this.source = "default";
      this.lastMtimeMs = null;
      this.logger.info("[鱼缸] 配置来源 内置默认");
      return this.currentConfig;
    }

    this.lastMtimeMs = mtime;
    const parsed = this.parseConfigText(raw);
    if (parsed !== null) {
      this.applyValidated(parsed);
      this.source = "file";
      this.logger.info(`[鱼缸] 配置来源 ${this.configPath}`);
    } else {
      this.currentConfig = cloneDefaultConfig();
      this.source = "default";
      this.logger.info("[鱼缸] 配置来源 内置默认");
    }
    return this.currentConfig;
  }

  getConfig(): FishConfig {
    if (!this.initialized) return this.init();
    const mtime = this.getMtimeMs(this.configPath);
    if (mtime === null) {
      if (this.source === "file") {
        this.currentConfig = cloneDefaultConfig();
        this.source = "default";
        this.lastMtimeMs = null;
        this.logger.info("[鱼缸] 配置已热更新（default）");
      }
      return this.currentConfig;
    }

    if (this.lastMtimeMs !== null && mtime === this.lastMtimeMs) {
      return this.currentConfig;
    }

    const raw = this.readFile(this.configPath);
    if (raw === null) {
      if (this.source === "file") {
        this.currentConfig = cloneDefaultConfig();
        this.source = "default";
        this.lastMtimeMs = null;
        this.logger.info("[鱼缸] 配置已热更新（default）");
      }
      return this.currentConfig;
    }

    this.lastMtimeMs = mtime;
    const parsed = this.parseConfigText(raw);
    if (parsed === null) {
      // Keep previous good config on parse error or non-object JSON.
      return this.currentConfig;
    }

    this.applyValidated(parsed);
    this.source = "file";
    this.logger.info("[鱼缸] 配置已热更新（file）");
    return this.currentConfig;
  }

  getSource(): ConfigSource {
    return this.source;
  }

  private parseConfigText(raw: string): Record<string, unknown> | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[鱼缸] 配置 fish.config.json 解析失败：${msg}`);
      return null;
    }
    if (!isPlainObject(parsed)) {
      this.logger.warn("[鱼缸] 配置 fish.config.json 不是对象，整份忽略");
      return null;
    }
    return parsed;
  }

  private applyValidated(parsed: Record<string, unknown>): void {
    const result = validateFishConfig(parsed);
    for (const warning of result.warnings) {
      this.logger.warn(`[鱼缸] 配置 ${warning}`);
    }
    this.currentConfig = result.config;
  }
}
