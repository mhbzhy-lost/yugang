/**
 * `browser-server/ssrf.mjs` 的带类型 TypeScript 再导出。
 */
import {
  SHARED_PROFILE_NAME as rawSharedProfileName,
  RESERVED_PERSONA_NAMES as rawReservedPersonaNames,
  domainMatches as rawDomainMatches,
  isBlockedHost as rawIsBlockedHost,
  isBlockedIp as rawIsBlockedIp,
  normalizeDomainRule as rawNormalizeDomainRule,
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

export const SHARED_PROFILE_NAME: string = rawSharedProfileName;
export const RESERVED_PERSONA_NAMES: ReadonlySet<string> = rawReservedPersonaNames;
export const isBlockedIp: (ip: string) => boolean = rawIsBlockedIp;
export const isBlockedHost: (hostname: string) => boolean = rawIsBlockedHost;
export const validateBrowserUrl: (
  rawUrl: string,
  options?: ValidateBrowserUrlOptions,
) => BrowserUrlValidationResult = rawValidateBrowserUrl;
export const sanitizePersonaDirName: (persona: string) => string = rawSanitizePersonaDirName;
export const normalizeDomainRule: (raw: string) => string = rawNormalizeDomainRule;
export const domainMatches: (candidate: string, rule: string) => boolean = rawDomainMatches;
export const validateRunId: (runId: string) => string = rawValidateRunId;
