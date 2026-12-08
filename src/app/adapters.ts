/**
 * 适配器装配（多平台 Spec §3.3）：纯装配函数 buildAdapterRegistry，解耦 env 与可测试注入缝。
 *
 * 生产 runtime 与并发集成测试共用同一缝：宿主把已构造好的协议客户端（或其工厂）交进来，
 * 这里只负责按平台注册进 AdapterRegistry；不读环境变量、不决定启用哪些平台（那是 runtime 的事）。
 * 平台地位平等：QQ 与微信各自注册，registry.forChatKey 按会话键路由。
 */
import type { ChannelAdapter } from "../channel/adapter.ts";
import { AdapterRegistry } from "../channel/registry.ts";
import { createQqAdapter, type QqOneBotClient } from "../adapters/qq/index.ts";

export interface AdapterAssemblyOptions {
  /** QQ 协议端（OneBot v11）：传宿主已构造的客户端——协议侧回调（入站图片下载许可、配速、重连补发）
   *  在构造期接线，适配器只做形态转换与委托。缺省不注册 QQ。 */
  qq?: { client: QqOneBotClient };
  /** 微信适配器工厂：runtime 用 createWeChatAdapter(createIlinkTransport(...)) 包装后经此注入；缺省不注册微信。
   *  工厂返回 undefined = 该平台启动前置不满足（如未登录），不注册但也不抛——其他平台照常服务。 */
  wechatTransportFactory?: () => ChannelAdapter | undefined;
}

/** 按传入的协议端装配注册表（已注册的平台重复装配会抛错——一个平台只有一条协议连接）。 */
export function buildAdapterRegistry(options: AdapterAssemblyOptions): AdapterRegistry {
  const registry = new AdapterRegistry();
  if (options.qq) registry.register(createQqAdapter(options.qq.client));
  if (options.wechatTransportFactory) {
    const wechat = options.wechatTransportFactory();
    if (wechat) registry.register(wechat);
    else console.error("[鱼缸] wechat 适配器未就绪（未登录 / 未配置），该平台不注册");
  }
  return registry;
}
