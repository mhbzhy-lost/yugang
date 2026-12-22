/**
 * `/关注` 机械命令（2026-12-22 回溯瘦身：特别关注名单自 watch 工具迁出主鱼工具面）。
 *
 * 名单只属于主人，写入口不必经模型：既不占工具面，也不给群友留「让鱼替自己加关注」的口子。
 * 这里只管命令解析、成员校验与整份名单通知；路由、主人闸、recent 剔除与回执入 outbox 由
 * `src/commands/index.ts` 统一负责（`/关注列表` 只读，`/关注`、`/取消关注` 写库）。
 *
 * 不变量：
 *  - 仅群聊（私聊没有可关注的群友）；
 *  - 加人必须过群成员名单（号是机器从引用 / @ 拿的也要核），取消例外——人退群后仍要能撤销；
 *  - 名单一有变化就把整份新名单交给宿主（`onWatchChanged`），内存镜像整份替换、撤销立即生效。
 */
import type { Context } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { isMasterUserOn, isPrivateChatKey, platformOfChatKey, type MasterMap } from "../channel/address.ts";
import type { ChannelMessage } from "../channel/types.ts";
import type { Fish } from "../harness.ts";
import { renderTemplate } from "../prompt/index.ts";
import { WatchDoc, type WatchedPerson, type WatchState } from "../store.ts";
import { IMAGE_PLACEHOLDER_RE, stripQuotedAuthorAt } from "./avscan.ts";

export type ParsedWatchCommand =
  | { readonly action: "list" }
  | { readonly action: "remove"; readonly targetToken?: string }
  | { readonly action: "add"; readonly targetToken?: string; readonly note: string };

export interface WatchCommandDeps {
  getFish: () => Fish;
  ctx: Context;
  /** 主人账号（旧形态为单字符串，视作 QQ 主人）；多平台传 MasterMap，按消息所在平台取号。 */
  master: string | MasterMap;
  /** 会话 → 当前群成员名单（宿主从当前群现拉）；未注入或名单为空一律回 `watch_no_members`。 */
  groupMembersOf?: (conversationId: string) => Promise<readonly { userId: string; nickname?: string; name?: string }[]>;
  /** 名单变更通知（整份新名单）：宿主据此整份替换内存镜像。 */
  onWatchChanged?: (conversationId: string, people: readonly WatchedPerson[]) => void;
}

/** 名单上限：超过后最早记的先出（FIFO）。 */
const WATCH_MAX_PEOPLE = 20;
/** 用户号形态：QQ 号纯数字，微信 ilink id 含字母 / 下划线；只排除空白与 chatKey 分隔符（`#` / `:` 会让地址拒解）。 */
const ID_SHAPE_RE = /^[^\s#:]+$/;
/** 自由文本首词只有是纯数字才算「号码 token」；`wxid_abc 备注A`、`2023年考过试` 整句当备注（微信 id 只能经引用 / @ 传入）。 */
const NUMERIC_TOKEN_RE = /^\d+$/;
/** `@某人` / `@某人(12345)`：名字只从备注里摘掉，目标号由路由按引用 / @ 列表补；括号里的号码才算 token。 */
const MENTION_TOKEN_RE = /^@([^\s()\u3000]+)(?:\((\d+)\))?(?=$|[\s\u3000])/;

const CMD_END = "(?=$|[\\s\\u3000])";
const LIST_RE = new RegExp(`^/关注列表${CMD_END}`);
const REMOVE_RE = new RegExp(`^/取消关注${CMD_END}([\\s\\S]*)$`);
const ADD_RE = new RegExp(`^/关注${CMD_END}([\\s\\S]*)$`);

/** 正文以 `@某人` / `@某人(12345)` 开头时把它从备注里摘掉（括号里的号码才算 token）。 */
function takeMention(body: string): { note: string; token?: string } {
  const match = MENTION_TOKEN_RE.exec(body);
  if (!match) return { note: body };
  return { note: body.slice(match[0].length).trim(), ...(match[2] ? { token: match[2] } : {}) };
}

/** 正文首词是纯数字 → 号码 token + 余下备注；否则整句都是备注。 */
function takeNumericToken(body: string): { note: string; token?: string } {
  const word = /^\S+/.exec(body)?.[0];
  if (word && NUMERIC_TOKEN_RE.test(word)) return { token: word, note: body.slice(word.length).trim() };
  return { note: body };
}

function withTarget(cmd: { action: "remove" } | { action: "add"; note: string }, token: string | undefined): ParsedWatchCommand {
  if (token === undefined) return cmd;
  return cmd.action === "remove" ? { action: "remove", targetToken: token } : { action: "add", targetToken: token, note: cmd.note };
}

/** 交给宿主的必须是脱离事务草稿的纯数据副本：commit 结算后草稿对象不可再读。 */
function plainPeople(people: readonly WatchedPerson[]): WatchedPerson[] {
  return people.map((p) => ({ userId: p.userId, ...(p.name !== undefined ? { name: p.name } : {}), note: p.note, at: p.at }));
}

/**
 * 解析 `/关注列表` / `/取消关注` / `/关注`（命令名后须为空白或结束，不误伤 `/关注一下我`）。
 *  - 先剥手机 QQ 引用回复自动带上的被引作者 `@` 前缀（仅当精确匹配 `quotedUserId`）：`@别人(10003) /关注 …` 不算本命令；
 *  - 引用回复时被引人的号由机器给出（有的客户端不自动带 `@` 前缀）：正文没写明目标就以他为准；
 *  - 自由文本里只有纯数字首词才算号码 token，`@某人` 只从备注里摘掉（目标由路由按 `msg.atOthers` 补）。
 */
export function parseWatchCommand(text: string, quotedUserId?: string): ParsedWatchCommand | null {
  const raw = text.trim();
  const withoutAt = stripQuotedAuthorAt(raw, quotedUserId);
  const stripped = withoutAt.replace(IMAGE_PLACEHOLDER_RE, "");
  const candidate = stripped === withoutAt ? withoutAt : stripped.replace(/^[\s\u3000]+/, "");
  const quotedToken = quotedUserId?.trim() || undefined;
  if (LIST_RE.test(candidate)) return { action: "list" };
  const remove = REMOVE_RE.exec(candidate);
  if (remove) {
    const mention = takeMention((remove[1] ?? "").trim());
    return withTarget({ action: "remove" }, mention.token ?? takeNumericToken(mention.note).token ?? quotedToken);
  }
  const add = ADD_RE.exec(candidate);
  if (!add) return null;
  const mention = takeMention((add[1] ?? "").trim());
  const numeric = takeNumericToken(mention.note);
  return withTarget({ action: "add", note: numeric.note }, mention.token ?? numeric.token ?? quotedToken);
}

export function isWatchCommandText(text: string, quotedUserId?: string): boolean {
  return parseWatchCommand(text, quotedUserId) !== null;
}

/**
 * 执行 `/关注` 命令并返回回执文案（校验不过也以文案返回，由路由统一入 outbox）。
 * 目标号优先取正文里的号码 token，其次路由按 `msg.atOthers[0]`（引用 / @ 某人时机器给出）。
 */
export async function runWatchCommand(
  deps: WatchCommandDeps,
  conv: Conversation,
  msg: ChannelMessage,
  cmd: ParsedWatchCommand,
): Promise<string> {
  const fish = deps.getFish();
  const messages = fish.prompts.messages;
  const say = (key: string): string => {
    const text = messages[key];
    if (text === undefined) throw new Error(`/关注 命令缺文案 ${key}`);
    return text;
  };
  const chatKey = msg.chatKey;
  const conversationId = String(conv.id);
  // chord 文档键与 pi-durable 的会话 id 各有品牌；`WatchState` 是接口（无隐式索引签名）又满足不了 chord 的 `JsonObject` 形参。
  // 与 runtime / boot 读名单同款按 `as never` 过桥，结果再断言回 `WatchState`（运行时拿到的仍是同一份事务草稿）。
  const conversationKey = conv.id as never;
  // 私聊没有可关注的群友：连只读的列名单也不受理
  if (isPrivateChatKey(chatKey)) return say("watch_group_only");

  if (cmd.action === "list") {
    const doc = (await fish.harness.snapshot(WatchDoc as never, conversationKey, deps.ctx)) as WatchState | undefined;
    const people: readonly WatchedPerson[] = doc?.people ?? [];
    if (people.length === 0) return say("watch_empty");
    return people.map((p) => `${p.name ? `${p.name}(${p.userId})` : p.userId}：${p.note}`).join("\n");
  }

  const target = cmd.targetToken ?? msg.atOthers?.[0];
  if (target === undefined || !ID_SHAPE_RE.test(target)) return say("watch_need_id");

  if (cmd.action === "remove") {
    // 取消不查群成员名单：人退群后名单里已经没有他，但仍要能撤销
    let after: readonly WatchedPerson[] | undefined;
    await fish.harness.commit(async (tx) => {
      const doc = (await tx.doc(WatchDoc as never, conversationKey)) as unknown as WatchState;
      const before = doc.people.length;
      const next = doc.people.filter((p) => p.userId !== target);
      doc.people = next;
      if (next.length !== before) after = plainPeople(next);
    }, deps.ctx);
    if (after === undefined) return renderTemplate(say("watch_not_found"), { userId: target });
    deps.onWatchChanged?.(conversationId, after);
    return renderTemplate(say("watch_removed"), { userId: target });
  }

  // 主人按消息所在平台判（微信主人在微信群才算主人；QQ 主人的号出现在微信群不算）
  if (isMasterUserOn(deps.master, platformOfChatKey(chatKey), target)) return say("watch_is_master");
  const note = cmd.note.trim();
  if (note === "") return say("watch_need_note");
  const members = (await deps.groupMembersOf?.(conversationId)) ?? [];
  if (members.length === 0) return say("watch_no_members");
  const member = members.find((m) => m.userId === target);
  if (!member) return renderTemplate(say("watch_unknown_member"), { userId: target });
  const name = member.nickname ?? member.name;
  let after: readonly WatchedPerson[] = [];
  await fish.harness.commit(async (tx) => {
    const doc = (await tx.doc(WatchDoc as never, conversationKey)) as unknown as WatchState;
    const existing = doc.people.find((p) => p.userId === target);
    if (existing) {
      existing.note = note;
      existing.at = Date.now();
      if (name) existing.name = name;
    } else {
      doc.people.push({ userId: target, ...(name ? { name } : {}), note, at: Date.now() });
    }
    if (doc.people.length > WATCH_MAX_PEOPLE) doc.people.splice(0, doc.people.length - WATCH_MAX_PEOPLE);
    after = plainPeople(doc.people);
  }, deps.ctx);
  deps.onWatchChanged?.(conversationId, after);
  return renderTemplate(say("watch_added"), { who: name ? `${name}(${target})` : target, note });
}
