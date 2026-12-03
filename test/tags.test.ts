import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROMPT_ROOT, REPO_ROOT } from "../src/paths.ts";
import { loadToolManifests } from "../src/tools/manifest.ts";
import { loadPrompts } from "../src/prompt/index.ts";
import { createTagsTool } from "../src/tools/tags/tool.ts";

test("tags 工具支持多词 token 全包含匹配（覆盖带括号/换词序的 Danbooru 角色 tag）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yugang-tags-"));
  const csvPath = join(dir, "danbooru.csv");
  writeFileSync(
    csvPath,
    [
      'robin_(honkai:_star_rail),4,12000,"hsr_robin,知更鸟"',
      'robin_(one_piece),4,9500,"nico_robin"',
      'firefly_(honkai:_star_rail),4,25000,"sam"',
      'star_hair_ornament,0,40000,""',
    ].join("\n"),
    "utf8",
  );
  try {
    const prompts = loadPrompts(PROMPT_ROOT);
    const manifest = loadToolManifests(join(REPO_ROOT, "src", "tools"), { memeTags: prompts.memeTags }).get("tags")!;
    const reg = createTagsTool(manifest, { prompts, tagsCsv: csvPath } as never);

    const run = async (keyword: string): Promise<string> => {
      const res = await reg.execute({ keyword }, {} as never, {} as never);
      return res.output.map((b) => ("text" in b ? b.text : "")).join("\n");
    };

    // 换词序 / 省略括号与冒号也能命中
    const bySeries = await run("robin star rail");
    assert.match(bySeries, /robin_\(honkai:_star_rail\)/);
    assert.doesNotMatch(bySeries, /robin_\(one_piece\)/);

    const reversed = await run("honkai robin");
    assert.match(reversed, /robin_\(honkai:_star_rail\)/);

    // 跨 name 与 aliases 联合匹配
    const mixedAlias = await run("firefly sam");
    assert.match(mixedAlias, /firefly_\(honkai:_star_rail\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tags 总表不截断后端角色，且单条详情置顶展示同 LoRA/同角色变体（如遐蝶二套）", async () => {
  const prompts = loadPrompts(PROMPT_ROOT);
  const manifest = loadToolManifests(join(REPO_ROOT, "src", "tools"), { memeTags: prompts.memeTags }).get("tags")!;
  const reg = createTagsTool(manifest, { prompts, tagsCsv: join(tmpdir(), "nonexistent.csv") } as never);
  const run = async (keyword?: string): Promise<string> => {
    const res = await reg.execute({ keyword } as never, {} as never, {} as never);
    return res.output.map((b) => ("text" in b ? b.text : "")).join("\n");
  };

  // 1. 平铺总表完整展示全部条目，不把靠后的角色腰斩
  const listText = await run("");
  assert.doesNotMatch(listText, /…$/);
  assert.match(listText, /castorice ·/);
  assert.match(listText, /castorice_gossamer ·/);
  assert.match(listText, /yaoguang ·/);

  // 2. 查「遐蝶」命中默认形态时，同系列首位必须立刻展示二套 castorice_gossamer
  const castoriceDetail = await run("遐蝶");
  assert.match(castoriceDetail, /castorice_gossamer · 遐蝶·Gossamer Flutter/);
  assert.match(castoriceDetail, /castorice_anima_v2\.safetensors/);

  // 3. 其他同 LoRA 多形态角色同样置顶展示变体
  const hyacineDetail = await run("hyacine");
  assert.match(hyacineDetail, /hyacine_cotton/);

  // 4. 多服装角色（如爱莉希雅 16 套）完整输出全部分段，不做预算截断
  const elysiaDetail = await run("elysia");
  assert.doesNotMatch(elysiaDetail, /另有.*段/);
  assert.match(elysiaDetail, /真我·人之律者|人之律者|Miss Pink/);
});
