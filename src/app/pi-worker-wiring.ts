/**
 * pi-worker 宿主桥接启停装配（自 src/app/runtime.ts 抽出，保持 runtime 薄装配定位）：
 * - 懒持有单例 `PiWorkerHostBridge`（未配 `PI_WORKER_SIDECAR_URL` 时不启桥，Worker 端 fail-closed）；
 * - 暴露 `turnRunner` 供 `createWorkerHostDeps({ piSrtRunTurn })` 挂接 `WorkerHostDeps.runTurn`；
 * - `start()` / `stop()` 供 src/index.ts 经 app.onStart / app.onStop 注册。
 */
import type { Models } from "@earendil-works/pi-ai";
import { CHATLOG_DIR } from "../paths.ts";
import { createPiSrtWorkerTurnRunner } from "../pi-worker-bridge/client.ts";
import { startPiWorkerHostBridge, type PiWorkerHostBridge } from "../pi-worker-bridge/host-bridge.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";

export interface PiWorkerWiring {
  readonly turnRunner: ReturnType<typeof createPiSrtWorkerTurnRunner>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface PiWorkerWiringDeps {
  readonly models: Models;
  readonly modelCircuit?: ModelCircuitBreaker;
}

const DEFAULT_BRIDGE_PORT = 9351;

export function createPiWorkerWiring(deps: PiWorkerWiringDeps): PiWorkerWiring {
  let bridge: PiWorkerHostBridge | undefined;
  const turnRunner = createPiSrtWorkerTurnRunner({
    bridgeOf: () => bridge,
    sidecarUrlOf: () => process.env.PI_WORKER_SIDECAR_URL,
    sidecarTokenOf: () => process.env.PI_WORKER_SIDECAR_TOKEN,
    chatlogRootOf: () => CHATLOG_DIR,
  });

  return {
    turnRunner,
    async start(): Promise<void> {
      if (!process.env.PI_WORKER_SIDECAR_URL?.trim()) return;
      const port = Number(process.env.PI_WORKER_BRIDGE_PORT ?? String(DEFAULT_BRIDGE_PORT));
      bridge = await startPiWorkerHostBridge({
        host: "0.0.0.0",
        advertiseHost: "fish.internal",
        port: Number.isFinite(port) && port > 0 ? port : DEFAULT_BRIDGE_PORT,
        models: deps.models,
        ...(deps.modelCircuit ? { modelCircuit: deps.modelCircuit } : {}),
      });
      console.log(`[鱼缸] pi-worker bridge listening on ${bridge.baseUrl}`);
    },
    async stop(): Promise<void> {
      if (!bridge) return;
      const current = bridge;
      bridge = undefined;
      await current.close();
    },
  };
}
