/**
 * installExtensions：默认人格扩展 + 每本单文件人格书的扩展、registry、harness settings。
 */
import { mkdirSync } from "node:fs";
import { createRegistry, defineExtension, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { hasAnyMasterConfigured } from "../tools/fs-shared.ts";
import { isMasterPrivateChat, normalizeMasters } from "../channel/address.ts";
import type { FishBase } from "./base.ts";
import type { ModelRef } from "./types.ts";
import { isStyleGuardModel, isUncensoredModel } from "../fish-config.ts";
import { makeFishExtension } from "./extension.ts";
import type { ToolSurfaceParts } from "./tool-surface.ts";

export interface ExtensionParts {
  fishExtension: Extension;
  personaExtensions: Map<string, Extension>;
  openers: Record<string, string>;
  registry: ReturnType<typeof createRegistry>;
  settings: {
    compaction: { enabled: boolean };
    extensions: readonly Extension[];
    restartLimit: number;
    afterFailedRun: "continue";
  };
}

export function installExtensions(
  state: FishBase & ToolSurfaceParts,
): ExtensionParts {
  const { options, prompts, mediaRoot, workspaceRoot } = state;
  const { tools } = state;

  const memoryKeyOfConversation = (conversationId: string): string | undefined =>
    state.memoryKeyByConversation.get(conversationId);
  const chatKeyOfConversation = (conversationId: string): string | undefined =>
    state.chatKeyByConversation.get(conversationId);
  const engagementOf = (chatKey: string) => options.engagementOf?.(chatKey) ?? "legacy";
  const isUncensoredModelOf = (chatKey: string, activeModel?: ModelRef): boolean => {
    const model = activeModel ?? options.modelForChat?.(chatKey)?.model ?? options.model;
    return isUncensoredModel(options.uncensoredModels?.() ?? [], model?.provider, model?.modelId);
  };
  const isStyleGuardModelOf = (chatKey: string, activeModel?: ModelRef): boolean => {
    const model = activeModel ?? options.modelForChat?.(chatKey)?.model ?? options.model;
    return isStyleGuardModel(options.styleGuardModels?.() ?? [], model?.provider, model?.modelId);
  };
  const hasMaster = hasAnyMasterConfigured({ master: options.master, masters: options.masters });
  const masters = normalizeMasters(options.masters ?? options.master);
  const isMasterPrivateOf = (chatKey: string): boolean => isMasterPrivateChat(masters, chatKey);

  const fishExtension = makeFishExtension("fish", { body: prompts.persona }, {
    tools,
    prompts,
    hasMaster,
    isMasterPrivateOf,
    memoryKeyOf: memoryKeyOfConversation,
    chatKeyOf: chatKeyOfConversation,
    engagementOf,
    isUncensoredModelOf,
    isStyleGuardModelOf,
  });
  const personaExtensions = new Map<string, Extension>();
  const openers: Record<string, string> = {};
  for (const [name, book] of Object.entries(prompts.personas)) {
    personaExtensions.set(name, makeFishExtension(`fish:${name}`, { body: book.body }, {
      tools: tools as readonly ToolRegistration[],
      prompts,
      hasMaster,
      isMasterPrivateOf,
      memoryKeyOf: memoryKeyOfConversation,
      chatKeyOf: chatKeyOfConversation,
      engagementOf,
      isUncensoredModelOf,
      isStyleGuardModelOf,
    }));
    if (book.opener) openers[name] = book.opener;
  }

  const registry = createRegistry();
  registry.install(fishExtension);
  for (const extension of personaExtensions.values()) registry.install(extension);
  if (options.reminderTask) {
    registry.install(defineExtension({ name: "fish:reminders", tasks: [options.reminderTask] }));
  }

  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(mediaRoot, { recursive: true });

  const settings = {
    compaction: { enabled: false },
    extensions: [fishExtension],
    restartLimit: 0,
    afterFailedRun: "continue" as const,
  };

  return { fishExtension, personaExtensions, openers, registry, settings };
}
