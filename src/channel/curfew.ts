/**
 * 禁言时段（本地时间）：
 * - 宵禁：00:00–08:00
 * - 午休：12:00–14:00
 * - 晚饭：18:00–19:00
 *
 * 期间不触发自由拍、不逛 B 站、不分享素材；@ 必答不经此闸，照常回复。
 *
 * 单一实现，两个消费面都读这里：
 * - `src/channel/engage-next.ts` 的自由拍与空拍自主门：禁言内不提交 ambient 拍、不掷自主门，
 *   `bili_search` / `video` / `say_words` 的浏览机会随之全部失效（fail closed，
 *   不靠模型自觉）；
 * - 旧弹药链（`src/tools/say-shared.ts` 的 `ammoCurfewAt` 别名，现仅 disabled 的
 *   `ammo_list` 与已停用的 ammoId 分支引用）。
 *
 * 改时段只改这里，不要去改调用点。平台无关：所有平台的会话共用同一张本机时段表。
 */

export const CURFEW_START_HOUR = 0;
export const CURFEW_END_HOUR = 8;

/** 禁言时段表（本地小时，左闭右开 `[startHour, endHour)`）。 */
export const CURFEW_WINDOWS: readonly (readonly [startHour: number, endHour: number])[] = [
  [CURFEW_START_HOUR, CURFEW_END_HOUR], // 宵禁 00:00–08:00
  [12, 14], // 午休 12:00–14:00
  [18, 19], // 晚饭 18:00–19:00
];

/** 该时刻是否落在任一禁言时段内（按本机时区的小时判定，与 localDay 同基准）。 */
export function isCurfewAt(nowMs: number): boolean {
  const hour = new Date(nowMs).getHours();
  return CURFEW_WINDOWS.some(([start, end]) => hour >= start && hour < end);
}
