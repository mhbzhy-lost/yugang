/**
 * 验模型：读 config/models.json 的角色表 → 打印全部角色与 byGroup 现状 → 对 models.main 跑一次最小补全 → 打印耗时、用量。
 *
 *   npm run ping
 *
 * 模型选择只认 config/models.json 的 models 角色表（main / vision / vision_fallback / drawer / browser / wan_image / image / embedding）
 * 与可选 models.byGroup，没有环境变量、没有启动参数。凭据只在进程内存里，输出里只有"已加载 / N 字符"和来源路径。
 */
import { createFishModels, assertModelExists } from "../src/model/models.ts";
import { describeModel, loadFishModels, type GroupModelsOverride } from "../src/model/config.ts";
import { probeModelConfig } from "../src/model/probe.ts";

const selection = loadFishModels();
const main = selection.main;
const shown = describeModel(main);

console.log("main           :", `${shown.provider}/${shown.model}`);
console.log("vision         :", `${selection.vision.providerId}/${selection.vision.modelId}`);
console.log("vision_fallback:", selection.visionFallback ? `${selection.visionFallback.providerId}/${selection.visionFallback.modelId}` : "(未配置)");
console.log("drawer         :", `${selection.drawer.providerId}/${selection.drawer.modelId}`);
console.log("browser        :", `${selection.browser.providerId}/${selection.browser.modelId}`);
console.log("wan_image      :", selection.wanImage ? `${selection.wanImage.provider}/${selection.wanImage.modelId}` : "(未配置)");
console.log("image          :", selection.image ? `${selection.image.provider}/${selection.image.modelId}` : "(未配置)");
console.log("embedding      :", selection.embedding ? `${selection.embedding.provider}/${selection.embedding.modelId} (dims ${selection.embedding.dimensions})` : "(未配置)");

function formatGroupOverride(override: GroupModelsOverride): string {
  const parts: string[] = [];
  if (override.main) parts.push(`main=${override.main.providerId}/${override.main.modelId}`);
  if (override.vision) parts.push(`vision=${override.vision.providerId}/${override.vision.modelId}`);
  if (override.visionFallback === null) parts.push("vision_fallback=off");
  else if (override.visionFallback) parts.push(`vision_fallback=${override.visionFallback.providerId}/${override.visionFallback.modelId}`);
  if (override.drawer) parts.push(`drawer=${override.drawer.providerId}/${override.drawer.modelId}`);
  if (override.browser) parts.push(`browser=${override.browser.providerId}/${override.browser.modelId}`);
  if (override.wanImage === null) parts.push("wan_image=off");
  else if (override.wanImage) parts.push(`wan_image=${override.wanImage.provider}/${override.wanImage.modelId}`);
  if (override.image) parts.push(`image=${override.image.provider}/${override.image.modelId}`);
  return parts.join(", ");
}

if (selection.byGroup) {
  for (const [groupKey, override] of Object.entries(selection.byGroup)) {
    console.log(`byGroup[${groupKey}]:`, formatGroupOverride(override));
  }
}

console.log("baseUrl        :", shown.baseUrl);
console.log("key            :", shown.key, "←", shown.keySource);

const models = createFishModels(main);
assertModelExists(models, main.providerId, main.modelId);

const model = models.getModel(main.providerId, main.modelId)!;
console.log("context  :", model.contextWindow, "| maxTokens:", model.maxTokens, "| input:", model.input.join("+"));

try {
  const result = await probeModelConfig(main);
  console.log("耗时     :", `${result.elapsedMs}ms`);
  console.log("回复     :", JSON.stringify(result.text));
  console.log("用量     :", `in ${result.usage.input} / out ${result.usage.output} / 计费 ${result.usage.cost}`);
  console.log("✓ 通了");
} catch (error) {
  console.error("✗ 模型探测失败：", error instanceof Error ? error.message : String(error));
  process.exit(1);
}
