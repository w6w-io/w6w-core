/**
 * @w6w/runtime — lib core for the reference runtime.
 *
 * Loads an app from a local directory, returns its manifest, and invokes its
 * Actions inside a least-privilege Deno Worker sandbox. Wrap this with an HTTP
 * service or a CLI in a separate package; the engine itself is transport-free.
 */
export { resolveSharedRoots } from "./src/shared.ts";
export { assertNoNpmDependencies, loadApp } from "./src/load-dir.ts";
export type { LoadedAction, LoadedApp } from "./src/loader.ts";
export {
  assembleLoadedApp,
  hookSource,
  loadedAppFromArtifact,
  manifestFromPackageJson,
  resolveAppEntry,
} from "./src/loader.ts";
export type { AppCode, AppPackageJson, DirCode, ExecCode } from "./src/loader.ts";
export { describeApp, describeExec } from "./src/sandbox/run-hook.ts";
export { describeExecNode } from "./src/sandbox/node-describe.ts";
export type { DescribedApp } from "./src/sandbox/protocol.ts";

export {
  authFor,
  describe,
  hostAllowed,
  invoke,
  invokeResolveFields,
  invokeTriggerHook,
  invokeTriggerResolveFields,
  prepareAuthorization,
  runAuthHook,
  signingFetch,
} from "./src/runtime.ts";
export {
  authorizationCacheKey,
  isExpiring,
  normalizeScopes,
  TOKEN_SKEW_MS,
} from "./src/authorization.ts";
export type {
  AuthorizationCacheKeyInput,
  CredentialPurpose,
  CredentialResolver,
} from "./src/authorization.ts";
export {
  instantMs,
  isRefreshable,
  KEEPALIVE_DEFAULT_MAX_IDLE_MS,
  KEEPALIVE_FAILURE_RETRY_MS,
  KEEPALIVE_GIVE_UP_MS,
  KEEPALIVE_LEAD_MS,
  keepAliveDecision,
  keepAliveMaxIdleMs,
  keepAliveNextCheckAt,
  mergeRefreshedCredential,
  normalizeHookRefreshedCredential,
  oauth2RefreshRequest,
  OAuthRefreshError,
} from "./src/refresh-policy.ts";
export type {
  KeepAliveDecision,
  KeepAliveInput,
  OAuth2RefreshRequestInput,
  OAuthCredentialShape,
} from "./src/refresh-policy.ts";
export type {
  AppDescription,
  CredentialHookKind,
  EgressInfo,
  InvokeOptions,
  InvokeResult,
  InvokeTriggerHookOptions,
  PrepareAuthorizationOptions,
  PreparedAuthorization,
  RunAuthHookOptions,
} from "./src/runtime.ts";
export type { SignableRequest } from "@w6w/types";
export type { WireResponse } from "./src/sandbox/protocol.ts";

export {
  appScopedChecks,
  checkHealth,
  checksCovering,
  connectionScopedChecks,
  rollUpHealth,
} from "./src/health.ts";
export type { CheckHealthOptions, HealthResult, HealthVerdict } from "./src/health.ts";
export { healthAllowlist } from "./src/loader.ts";
// Feed parsing lives in the runtime so a publisher never reimplements it; a
// feed-backed check receives the parsed entries as `input.feed`.
export { feedListItems, latestPerId, parseChannelMeta, parseFeed } from "./src/feed.ts";
export type { LoadedHealthCheck } from "./src/loader.ts";

export { resolveParams } from "./src/resolve.ts";
export {
  RESOLVE_FIELDS_MAX_OPTIONS,
  RESOLVE_FIELDS_TIMEOUT_MS,
  sanitizeResolveFieldsOutput,
} from "./src/resolve-fields.ts";
export {
  applyOverrides,
  dedupeSignedHeaders,
  deepMerge,
  isPath,
  mergeValue,
  parseOverrideKey,
  parseOverridePath,
  readPath,
  selectsRequest,
  setPath,
  splitBodyOverrides,
} from "./src/overrides.ts";
export type { BodyOverride, OverrideKey, PathSegment } from "./src/overrides.ts";
export { runHook } from "./src/sandbox/run-hook.ts";
export type { RunHookOptions, SandboxUsage } from "./src/sandbox/run-hook.ts";

export {
  buildOnSocket,
  checkTarget,
  MAX_SOCKET_IO_BYTES,
  openConnectionSocket,
  openSocket,
  runHandshake,
} from "./src/socket.ts";
export type { SocketSession } from "./src/socket.ts";

export { credentialError, LoadError, W6WError } from "./src/errors.ts";
export type { ErrorPhase } from "./src/errors.ts";
export { appAllowPrivate, assertPublicDestination, pinnedFetch } from "./src/private-egress.ts";
export type { PublicDestination, PublicDestinationOptions } from "./src/private-egress.ts";
