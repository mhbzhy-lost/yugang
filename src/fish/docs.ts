/**
 * 鱼缸自己的 durable doc/entry 定义（2026-11-05 从 harness.ts 拆出）。
 *
 * 只放 `fish.*` 的文档形状；`harness.ts` 继续 re-export，外部 importer（runtime.ts）
 * 不用改。store.ts 自己的 fish.chats / fish.outbox / fish.watch 不在这里。
 */
import { defineEntry } from "@earendil-works/pi-durable";

/** 群档案作为一条 system 消息放进 transcript，只在建会话时写一次。 */
export const GroupProfileEntry = defineEntry("fish.group-profile");
