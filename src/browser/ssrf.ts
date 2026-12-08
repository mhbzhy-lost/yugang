/**
 * `browser-server/ssrf.mjs` 的带类型 TypeScript 再导出。
 */
import {
  isBlockedHost as rawIsBlockedHost,
  isBlockedIp as rawIsBlockedIp,
  sanitizePersonaDirName as rawSanitizePersonaDirName,
  validateBrowserUrl as rawValidateBrowserUrl,
  validateRunId as rawValidateRunId,
} from "../../browser-server/ssrf.mjs";

export type BrowserUrlValidationResult =
  | { readonly ok: true; readonly url: string; readonly hostname: string }
  | { readonly ok: false; readonly reason: string };

export interface ValidateBrowserUrlOptions {
  readonly allowWs?: boolean;
}

export const isBlockedIp: (ip: string) => boolean = rawIsBlockedIp;
export const isBlockedHost: (hostname: string) => boolean = rawIsBlockedHost;
export const validateBrowserUrl: (
  rawUrl: string,
  options?: ValidateBrowserUrlOptions,
) => BrowserUrlValidationResult = rawValidateBrowserUrl;
export const sanitizePersonaDirName: (persona: string) => string = rawSanitizePersonaDirName;
export const validateRunId: (runId: string) => string = rawValidateRunId;
