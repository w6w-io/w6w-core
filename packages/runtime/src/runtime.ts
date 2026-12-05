/**
 * Runtime façade — the two capabilities the lib core exposes over a LoadedApp:
 *   describe()  -> the app's public manifest (App + Actions + Auth)
 *   invoke()    -> run an Action through the Invocation resolution sequence
 *
 * Credential handling lives here. The host passes the full Connection (with its
 * opaque credential) into invoke(). The runtime:
 *   - exposes only the REDACTED connection to the action hook;
 *   - routes every outbound request the action makes through the `sign` hook,
 *     which runs in its own network-less worker and is the only code given the
 *     credential;
 *   - performs the real network call itself, after an egress allowlist check.
 */
import type {
  Connection,
  ConnectionBinding,
  FileRef,
  Invocation,
  RedactedConnection,
  RequestOverrides,
  ResolvedAuthorization,
  ResolveFieldsInput,
  ResolveFieldsOutput,
  SignableRequest,
  TriggerHookKind,
} from "@w6w/types";
import { ACTION_TIMEOUT_DEFAULT_MS, actionTimeoutMs, redact } from "@w6w/types";
import { hookSource } from "./loader.ts";
import type { LoadedApp, LoadedAuth } from "./loader.ts";
import { applyOverrides, dedupeSignedHeaders, selectsRequest } from "./overrides.ts";
import { resolveParams } from "./resolve.ts";
import { runHook, type SandboxUsage } from "./sandbox/run-hook.ts";
import type { WireResponse } from "./sandbox/protocol.ts";
import { egressFailure, type EgressInfo, egressInfo } from "./egress.ts";
import { assertPublicDestination, pinnedFetch } from "./private-egress.ts";
import type { PublicDestinationOptions } from "./private-egress.ts";
import { credentialError, W6WError } from "./errors.ts";
import {
  type CredentialPurpose,
  type CredentialResolver,
  pickDerivedToken,
} from "./authorization.ts";
import { RESOLVE_FIELDS_TIMEOUT_MS, sanitizeResolveFieldsOutput } from "./resolve-fields.ts";
import { openConnectionSocket, type SocketSession } from "./socket.ts";

export type { EgressInfo };
export { DEFAULT_EGRESS_BODY_LIMIT } from "./egress.ts";
// `describe` lives in its own runtime-neutral module (reached by `@w6w/runtime/assemble`).
export { describe } from "./description.ts";
export type { AppDescription } from "./description.ts";

export interface InvokeOptions {
  /** The full Connection, including its opaque credential. Held by the host; never exposed to the action. */
  connection?: Connection;
  timeoutMs?: number;
  onLog?: (level: string, message: string, data?: unknown) => void;
  /**
   * The action's `execute` Worker's resource use (`SandboxUsage`), reported once it ends — also
   * when it fails. Auth hooks run in Workers of their own and are not counted.
   */
  onUsage?: (usage: SandboxUsage) => void;
  /**
   * Observability hook: called once per outbound request the action/trigger
   * makes — including requests that failed before a response (`status: 0` and
   * `error` set).
   */
  onEgress?: (info: EgressInfo) => void;
  /**
   * Capture the full URL, headers and bodies of each outbound request on
   * `onEgress` (credentials redacted). Off by default: the record then carries
   * only the metering fields.
   */
  captureEgress?: boolean;
  /** Per-body cap for `captureEgress`, in bytes. Defaults to 32 KiB. */
  egressBodyLimit?: number;
  /**
   * Host-mediated `ctx.file.read`/`ctx.file.create` implementations. Both must
   * be supplied for `ctx.file` to be enabled in the sandbox (DC-3: a
   * conforming host implements the whole two-method capability or none of
   * it). The `sign` hook never receives either — same reason it gets no
   * `onFetch` today (below, `signingFetch`'s `runHook` call for `sign`).
   */
  onFileRead?: (refId: string) => Promise<{ ref: FileRef; bytes: Uint8Array }>;
  onFileCreate?: (
    input: { bytes: Uint8Array; contentType: string; filename: string },
  ) => Promise<FileRef>;
  /**
   * Replace the `sign` hook AND host egress as ONE unit (rfcs/hook-runtime.md
   * `ctx.fetch` steps 1-2: "the host" is both the spoke, which owns step 1, and
   * this transport's implementer — the hub — which owns step 1 again plus
   * step 2's `sign`). When set, `signingFetch` hands it the request
   * post-override and pre-sign-checked, but UNSIGNED — the transport is the
   * only thing that touches the wire, so no local `sign` hook runs and no
   * local host egress happens. Every other credential-bearing path is refused
   * while this is set: a Connection carrying a credential, a `needs_refresh`
   * Connection (`refresh` never runs), and a Connection with a socket
   * `target` (no connect is attempted). Unset, behaviour is unchanged.
   */
  egressTransport?: (request: SignableRequest) => Promise<WireResponse>;
  /**
   * The host's owner of the credential source and its refresh. When set,
   * `prepareAuthorization` asks it for the Connection's authorization instead of
   * reading `connection.credential`, and core never runs the Auth `refresh`
   * hook. Unset, behaviour is unchanged. Never consulted under `egressTransport`.
   */
  credentialResolver?: CredentialResolver;
  /**
   * What `hostFetch` does with a 301/302/303/307/308 from the destination.
   * `"same-host"` (the default, and what unset means) keeps today's behaviour
   * byte for byte: a redirect to the SAME hostname is re-issued — on any port
   * or scheme, with the signed headers — and a different hostname is refused.
   * `"refuse"` returns the FIRST redirect response as-is (status, headers and
   * body, so the caller sees the 3xx): no second request is made and the
   * `Location` is never contacted. Use it for a credential-bearing call to a
   * peer whose contract says the host never follows redirects, since a
   * same-hostname hop on another port or scheme would otherwise receive the
   * bearer token and the body. Applies to every host egress this invocation
   * makes (the `ctx.fetch` of the action/trigger hook and the in-core
   * `refresh` arm); it has no effect under `egressTransport`, which owns egress.
   * Fails closed: a value other than unset or `"same-host"` refuses too.
   */
  redirects?: "same-host" | "refuse";
  /** Private-egress guard seam: inject a resolver (tests) or `allowPrivate`. */
  egressGuard?: PublicDestinationOptions;
  /**
   * How long a read-only request (GET/HEAD, no body) may wait for response
   * headers before a second copy is sent; the first to answer wins. Default
   * `HEDGE_AFTER_MS_DEFAULT` (15 s); `0` turns hedging off. Only applies when
   * the request's limit leaves room for the second copy (limit > 2 × this).
   */
  hedgeAfterMs?: number;
}

export interface InvokeResult {
  value: unknown;
}

/**
 * Pick the LoadedAuth a Connection refers to, by `auth` key. Strict: a key the
 * app does not declare throws `auth_not_found` rather than falling back to some
 * other auth, because signing a Connection with a different auth method's hooks
 * is a credential-confusion bug, not a convenience. The message names keys and
 * ids only, never a credential.
 */
export function authFor(app: LoadedApp, connection: Connection): LoadedAuth {
  const found = app.auths.find((a) => a.auth.key === connection.auth);
  if (!found) {
    throw credentialError(
      "auth_not_found",
      `Connection "${connection.id}" names auth "${connection.auth}", which app ` +
        `"${app.manifest.id}" does not declare.`,
    );
  }
  return found;
}

/**
 * Does `host` satisfy one entry of `w6w.network.allow`?
 *
 * Exact hostnames are the norm. Two wildcard forms exist because a whole class
 * of SaaS APIs is addressed by a *per-tenant* host that no manifest can
 * enumerate ahead of time — `acme.zendesk.com`, `acme.myshopify.com`,
 * `acme.my.salesforce.com`, or a self-hosted WordPress at an arbitrary domain:
 *
 *   - `"*.zendesk.com"` — any subdomain, at any depth, of `zendesk.com`. The
 *     apex itself is NOT matched: it is a different host and should be listed
 *     separately if the app really calls it.
 *   - `"*"` — any host. This opts the app out of egress restriction entirely,
 *     so it is only appropriate for apps whose endpoint is a user-supplied URL
 *     (self-hosted installs). Hosts SHOULD surface it prominently at install.
 *
 * Matching is case-insensitive; hostnames from `URL` are already lowercased.
 */
export function hostAllowed(allowlist: readonly string[], host: string): boolean {
  for (const entry of allowlist) {
    if (entry === "*") return true;
    const pattern = entry.toLowerCase();
    if (pattern === host) return true;
    if (pattern.startsWith("*.") && host.endsWith(pattern.slice(1))) return true;
  }
  return false;
}

/** Redirect statuses `hostFetch` will consider following on the SAME host. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Same-host redirects `hostFetch` follows before giving up on a loop. */
const MAX_SAME_HOST_REDIRECTS = 5;

/**
 * How long a read-only request (GET/HEAD, no body) may go without response
 * headers before a second, identical request is sent beside it. Whichever
 * answers first is used; the other is aborted. A vendor that intermittently
 * stalls one request for a minute while its next answers in a second
 * (Eventbrite, measured 2026-11-24: ~1 s normally, 65–78 s stalls at random,
 * all of it before the first byte) then costs ~15 s, not ~70 s. The original
 * request is never cut short, so a GET that is merely slow every time is no
 * slower than before. See hook-runtime.md §Timeouts and cancellation.
 */
export const HEDGE_AFTER_MS_DEFAULT = 15_000;

/**
 * Perform a request on the host: enforce the allowlist, then fetch — in
 * manual-redirect mode, since "follow" cannot be selected per-host (the
 * option is chosen before the destination is known). Every redirect
 * therefore surfaces here first:
 *   - a redirect to a DIFFERENT hostname is refused outright, with the same
 *     `egress_denied` shape as the initial allowlist check. It is never
 *     followed and never re-checked against the allowlist — the rule is "the
 *     host changed", not "the new host happens to also be allowed".
 *   - a redirect to the SAME hostname is re-issued by this function itself,
 *     per the Fetch spec's method/body rules (`303`, or `301`/`302` with a
 *     non-`GET`/`HEAD` method, drop to `GET` with no body; `307`/`308`
 *     preserve both). Headers carry forward unchanged: same host, so the
 *     signed credential legitimately travels.
 * The loop is capped at `MAX_SAME_HOST_REDIRECTS` hops; past that it throws
 * `too_many_redirects` rather than let a self-redirecting host hang the
 * invocation until the timeout.
 *
 * `timeoutMs` mirrors `runHook`'s own default (`sandbox/run-hook.ts`, 30s) —
 * the sandboxed hook wrapping this call is already bounded, but this bare
 * `fetch` was not: a stalled third-party host (no error, just silence) hung
 * the whole invocation forever, with nothing to show for it since no promise
 * ever settled (surfaced by the repo-sync feature's "Sync now" never
 * resolving). The `AbortController`/timer spans the WHOLE redirect loop, not
 * one hop, so the 30s bound stays per request, as it was before redirects
 * were followed here.
 *
 * `redirects` (`InvokeOptions.redirects`) selects the policy above:
 * `undefined` / `"same-host"` is the behaviour described; `"refuse"` returns
 * the FIRST 301/302/303/307/308 response as-is (status, headers, body) with no
 * second request. It fails closed: any other value refuses too.
 */
async function hostFetch(
  allowlist: string[],
  req: SignableRequest,
  timeoutMs = 30_000,
  redirects?: InvokeOptions["redirects"],
  egressGuard?: PublicDestinationOptions,
  hedgeAfterMs = HEDGE_AFTER_MS_DEFAULT,
): Promise<WireResponse> {
  let host: string;
  try {
    host = new URL(req.url).hostname;
  } catch {
    throw new W6WError(
      "invalid_request_url",
      "execute",
      `Hook produced an invalid URL: ${req.url}`,
    );
  }
  if (!hostAllowed(allowlist, host)) {
    throw new W6WError(
      "egress_denied",
      "execute",
      `Request to "${host}" is not in the app's network allowlist.`,
    );
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let currentUrl = req.url;
    let method = req.method;
    let body = req.body ?? undefined;
    let hop = 0;
    for (;;) {
      let res: Response;
      try {
        // F-1: resolve + refuse private on EVERY hop, then connect to the
        // address that was checked (http: pinned; https: see private-egress.ts).
        const readOnly = (method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD") &&
          (body === undefined || body === null);
        res = await hedgedFetch(
          currentUrl,
          {
            method,
            headers: req.headers,
            // A5 (runtime.ts:180): a Uint8Array body passes through to the real
            // fetch UNCHANGED — no stringify, no re-encode. Deno's own `lib`
            // types this call's `body` as `BufferSource | ... | string`, which
            // structurally includes `Uint8Array` at runtime (confirmed:
            // `fetch`'s body accepts a `Uint8Array` directly in Deno), but the
            // compiler's overload resolution here narrows on the union in a way
            // that rejects it type-only — the cast documents that mismatch
            // rather than papering over an actual behavior change.
            body: body as BodyInit | null | undefined,
            redirect: "manual",
          },
          controller.signal,
          egressGuard,
          readOnly && hedgeAfterMs > 0 && timeoutMs > 2 * hedgeAfterMs ? hedgeAfterMs : 0,
        );
      } catch (err) {
        if (err instanceof W6WError) throw err;
        if (controller.signal.aborted) {
          throw new W6WError(
            "fetch_timeout",
            "execute",
            `Request to "${host}" timed out after ${timeoutMs}ms.`,
          );
        }
        throw err;
      }
      const location = res.headers.get("location");
      // `redirects: "refuse"`: the first redirect response is the answer — it
      // takes the plain-response return below, so nothing is re-issued and the
      // `Location` is never parsed, let alone contacted.
      // Fails CLOSED: only `undefined` and `"same-host"` follow, so a value the
      // type forbids (`"Refuse"`, `true`, `null`, a typo) refuses rather than
      // silently re-enabling same-host following on a credential-bearing call.
      const refused = redirects !== undefined && redirects !== "same-host" &&
        REDIRECT_STATUSES.has(res.status);
      if (refused || !REDIRECT_STATUSES.has(res.status) || !location) {
        const headers: Record<string, string> = {};
        res.headers.forEach((v, k) => (headers[k] = v));
        return {
          status: res.status,
          statusText: res.statusText,
          headers,
          body: new Uint8Array(await res.arrayBuffer()),
        };
      }
      // A redirect response body is never used; drain it before moving on.
      await res.body?.cancel();
      let next: URL;
      try {
        next = new URL(location, currentUrl);
      } catch {
        throw new W6WError(
          "invalid_request_url",
          "execute",
          `Redirect from "${host}" carries an invalid Location: ${location}`,
        );
      }
      if (next.hostname !== host) {
        throw new W6WError(
          "egress_denied",
          "execute",
          `Redirect from "${host}" to "${next.hostname}" crosses hosts; refused.`,
        );
      }
      hop++;
      if (hop > MAX_SAME_HOST_REDIRECTS) {
        throw new W6WError(
          "too_many_redirects",
          "execute",
          `Exceeded ${MAX_SAME_HOST_REDIRECTS} same-host redirects from "${host}".`,
        );
      }
      const methodUpper = method.toUpperCase();
      const dropsBody = res.status === 303 ||
        ((res.status === 301 || res.status === 302) && methodUpper !== "GET" &&
          methodUpper !== "HEAD");
      if (dropsBody) {
        method = "GET";
        body = undefined;
      }
      currentUrl = next.toString();
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One hop of `hostFetch`: resolve + refuse private (F-1), then the pinned fetch.
 * With `hedgeAfterMs > 0`, a request with no response headers after that long
 * gets a second identical copy; the first to answer wins and the other is
 * aborted (its pinned proxy and client close with it). Before the hedge fires,
 * a failure is final; after, the request fails only when both copies have.
 * `outer` (the whole-request timer) aborts every copy, so the overall limit and
 * the `fetch_timeout` it maps to are unchanged.
 */
function hedgedFetch(
  url: string,
  init: RequestInit,
  outer: AbortSignal,
  egressGuard: PublicDestinationOptions | undefined,
  hedgeAfterMs: number,
): Promise<Response> {
  const attempt = () => {
    const ac = new AbortController();
    if (outer.aborted) ac.abort();
    else outer.addEventListener("abort", () => ac.abort(), { once: true });
    const p = (async () => {
      const dest = await assertPublicDestination(url, egressGuard);
      return (await pinnedFetch(url, dest, { ...init, signal: ac.signal }, egressGuard?.fetchImpl))
        .response;
    })();
    return { p, ac };
  };
  const first = attempt();
  if (hedgeAfterMs <= 0) return first.p;
  return new Promise<Response>((resolve, reject) => {
    const copies = [first];
    let settled = false;
    let failed = 0;
    let lastErr: unknown;
    const watch = (c: ReturnType<typeof attempt>) =>
      c.p.then(
        (res) => {
          if (settled) {
            res.body?.cancel().catch(() => {});
            return;
          }
          settled = true;
          clearTimeout(timer);
          for (const o of copies) if (o !== c) o.ac.abort();
          resolve(res);
        },
        (err) => {
          failed++;
          lastErr ??= err;
          if (settled) return;
          // Before the hedge fires there is no other copy to wait for.
          if (failed >= copies.length) {
            settled = true;
            clearTimeout(timer);
            for (const o of copies) o.ac.abort();
            reject(lastErr);
          }
        },
      );
    const timer = setTimeout(() => {
      if (settled || outer.aborted) return;
      const second = attempt();
      copies.push(second);
      watch(second);
    }, hedgeAfterMs);
    watch(first);
  });
}

/**
 * Build the fetch handler a hook's `ctx.fetch` routes through: run the auth
 * `sign` hook (network-less, the only code holding the credential), perform the
 * real request on the host, and report the result to `onEgress`.
 *
 * Shared by `invoke`, `invokeTriggerHook` and `checkHealth` so every surface
 * signs, enforces the allowlist and observes egress identically.
 *
 * `allowlist` is explicit rather than read off the app, because a health check
 * runs under a composed allowlist — the app's hosts plus its own — and that
 * widening is only ever granted to an UNSIGNED check. Passing `auth: undefined`
 * is how a caller says "do not sign this".
 */
export function signingFetch(
  app: LoadedApp,
  auth: LoadedAuth | undefined,
  credential: unknown,
  opts: InvokeOptions,
  allowlist: string[] = app.netAllowlist,
  overrides?: RequestOverrides,
): (request: SignableRequest) => Promise<WireResponse> {
  const canSign = !!auth?.hooks.has("sign");
  // Per-invocation counters, closed over so `target: "first"` / `"first-write"`
  // mean the first request of THIS invocation — the handler is built fresh for
  // each `invoke()`, so there is no state to leak between runs.
  let index = 0;
  let writeIndex = 0;
  return async (request: SignableRequest): Promise<WireResponse> => {
    // Caller overrides are merged BEFORE `sign` runs, but ordering alone does
    // not keep an override from riding beside auth: header keys are
    // case-sensitive in JS while Fetch comma-joins case variants, so an
    // override `Authorization` survives next to a `sign` that writes
    // `authorization`. The post-sign `dedupeSignedHeaders` below (case-
    // insensitive, signer's write wins) is what guarantees an override can add
    // a header but never hijack authentication.
    let outgoing = request;
    if (overrides && selectsRequest(overrides, request, { index, writeIndex })) {
      outgoing = applyOverrides(request, overrides);
    }
    index++;
    if (!["GET", "HEAD"].includes(request.method.toUpperCase())) writeIndex++;

    let signed = outgoing;
    // Pre-sign destination check (rfcs/hook-runtime.md `ctx.fetch` step 1, run
    // before step 2's signing): checked on `outgoing` — the post-override
    // request, never the raw `request` and never `signed` — so a `sign` hook
    // cannot rescue an off-allowlist destination by rewriting it, and its
    // worker is never even spawned for one. This is ADDITIONAL to, not a
    // replacement for, `hostFetch`'s own check below: that one still guards
    // the SIGNED request, in case `sign` itself rewrites the destination off
    // the allowlist.
    {
      let destHost: string;
      try {
        destHost = new URL(outgoing.url).hostname;
      } catch {
        throw new W6WError(
          "invalid_request_url",
          "execute",
          `Hook produced an invalid URL: ${outgoing.url}`,
        );
      }
      if (!hostAllowed(allowlist, destHost)) {
        throw new W6WError(
          "egress_denied",
          "execute",
          `Request to "${destHost}" is not in the app's network allowlist.`,
        );
      }
    }
    if (canSign && auth && !opts.egressTransport) {
      // `sign` runs in its own worker with NO network, and is the only code
      // given the (live, post-refresh) credential. It injects auth. Skipped
      // when `egressTransport` is set: that transport replaces `sign` AND
      // host egress as one unit, so no credential-bearing hook runs here.
      signed = await runHook<SignableRequest>({
        ...hookSource(app),
        selector: { kind: "auth", key: auth.auth.key, hook: "sign" },
        input: { request: outgoing, credential },
        timeoutMs: opts.timeoutMs,
        // no onFetch -> the sign worker cannot make network calls.
      });
    }
    // Unconditional: also covers callers that never pass overrides (the hub
    // signer hands in a spoke-merged request). When `sign` did not run,
    // `signed === outgoing` and this is a no-op.
    signed = dedupeSignedHeaders(outgoing, signed);
    const capture = { capture: opts.captureEgress, bodyLimit: opts.egressBodyLimit, durationMs: 0 };
    const egressStart = Date.now();
    try {
      const res = opts.egressTransport ? await opts.egressTransport(signed) : await hostFetch(
        allowlist,
        signed,
        opts.timeoutMs,
        opts.redirects,
        opts.egressGuard,
        opts.hedgeAfterMs,
      );
      opts.onEgress?.(
        egressInfo(signed, res, { ...capture, durationMs: Date.now() - egressStart }),
      );
      return res;
    } catch (err) {
      // A denied/failed request is still an egress event worth observing.
      opts.onEgress?.(
        egressFailure(signed, err, { ...capture, durationMs: Date.now() - egressStart }),
      );
      throw err;
    }
  };
}

/**
 * `runHook`'s worker boundary forwards only an Error's `.message` across
 * `postMessage`, dropping `.code` (the same problem `runAuthHook`'s
 * `deniedByAllowlist` flag already solves for the credential-lifecycle
 * hooks) — so a request this runtime's own `onFetch` denies itself (the
 * pre-sign check, `hostFetch`'s allowlist/redirect checks, or the hop cap)
 * comes back from `runHook` as a generic `hook_failed`, indistinguishable
 * from the hook's own business-logic failure. Wraps `onFetch` to remember
 * the last `W6WError` it raised, and returns an `unwrap` that restores it in
 * place of that generic wrapper — but only when the incoming `hook_failed`'s
 * message matches the remembered denial's message (`run-hook.ts` forwards
 * the underlying error's `.message` faithfully, so a genuine re-surfaced
 * denial and its remembered copy share the exact string). A no-op for any
 * other error, including a later, unrelated failure that merely happens to
 * reach `runHook` after an earlier denial the hook itself caught and
 * swallowed.
 */
function withDeniedUnwrap(
  onFetch: (request: SignableRequest) => Promise<WireResponse>,
  hookTimeoutMs: number = ACTION_TIMEOUT_DEFAULT_MS,
): {
  onFetch: (request: SignableRequest) => Promise<WireResponse>;
  unwrap: (err: unknown) => never;
} {
  let denied: W6WError | undefined;
  // Requests still waiting on the vendor, by sequence number → hostname. When the hook's own
  // deadline fires while one of these is open, the vendor is what the hook was waiting on, so the
  // error names it (`fetch_timeout`) instead of the opaque `hook_timeout` "Worker timed out".
  // `hostFetch`'s own timer cannot do this: it starts after the worker's and has the same length,
  // so the worker's always fires first.
  const inFlight = new Map<number, string>();
  let seq = 0;
  return {
    onFetch: async (request: SignableRequest): Promise<WireResponse> => {
      const id = seq++;
      let host = "";
      try {
        host = new URL(request.url).hostname;
      } catch { /* hostFetch reports the bad URL itself */ }
      inFlight.set(id, host);
      try {
        return await onFetch(request);
      } catch (err) {
        if (err instanceof W6WError) denied = err;
        throw err;
      } finally {
        inFlight.delete(id);
      }
    },
    unwrap: (err: unknown): never => {
      if (
        denied && err instanceof W6WError && err.code === "hook_failed" &&
        err.message === denied.message
      ) {
        throw denied;
      }
      if (err instanceof W6WError && err.code === "hook_timeout" && inFlight.size > 0) {
        const hosts = [...new Set(inFlight.values())].filter((h) => h !== "");
        const named = hosts.length > 0 ? `"${hosts.join('", "')}"` : "the remote host";
        throw new W6WError(
          "fetch_timeout",
          err.phase,
          `Request to ${named} got no answer within the ${hookTimeoutMs}ms limit for this call.`,
          { hosts, timeoutMs: hookTimeoutMs },
        );
      }
      throw err;
    },
  };
}

/**
 * Fail-closed guard (T1.5, RECONCILE R-30): a `serviceAccount` auth never runs
 * without the host's credential resolver. Without one, core would hand the
 * stored source payload (the reusable private key) to `sign` or to an unsigned
 * hook, which the network-less `sign` contract forbids — only a derived token
 * may reach it. Keyed on `auth.auth.type`, NEVER on the presence of a
 * `serviceAccount` block (the validator accepts one on other types, R-17).
 * The text is fixed: no credential, id or key is ever interpolated.
 */
export function assertServiceAccountResolver(auth: LoadedAuth): void {
  if (auth.auth.type === "serviceAccount") {
    throw credentialError(
      "provider_unsupported",
      "A serviceAccount connection needs the host's credential resolver; none was supplied.",
    );
  }
}

export interface PrepareAuthorizationOptions {
  purpose: CredentialPurpose;
  credentialResolver?: CredentialResolver;
  egressTransport?: InvokeOptions["egressTransport"];
  timeoutMs?: number;
  /** `InvokeOptions.redirects`, for the in-core `refresh` arm's egress. */
  redirects?: InvokeOptions["redirects"];
  /** Private-egress guard seam (resolver / opt-out), see `private-egress.ts`. */
  egressGuard?: PublicDestinationOptions;
}

export interface PreparedAuthorization {
  /** What the host (or the legacy path) resolved for this preparation. */
  authorization: ResolvedAuthorization;
  /** Exactly what the `sign`/`handshake` hook receives as `credential`. */
  signCredential: unknown;
  /** The redacted projection exposed to the action. */
  redacted: RedactedConnection;
}

/**
 * The one host-realm seam every Connection's authorization passes through
 * (`invoke`, `invokeTriggerHook`, `invokeResolveFields`, a signed health check).
 * It runs on the HOST side of the worker boundary; what it returns as
 * `signCredential` is the only credential-bearing value placed in a `sign` or
 * `handshake` worker's input.
 *
 * Applies the Connection lifecycle gates first (`pending`/`revoked`/`broken`
 * throw their codes before any resolver is consulted). Then:
 *   - `egressTransport` set: the transport owns signing AND egress, so no
 *     credential-bearing path may run — the resolver is never called and the
 *     result is `{ kind: "none" }`;
 *   - a `credentialResolver`: it owns the source and refresh. For `connected` and
 *     `needs_refresh` it is called exactly once; core never reads
 *     `connection.credential` and never runs `refresh`;
 *   - neither: today's behaviour — the Connection's own opaque credential, with
 *     the in-core `needs_refresh` -> `refresh` arm for embedders without a server.
 */
export async function prepareAuthorization(
  app: LoadedApp,
  auth: LoadedAuth,
  connection: Connection,
  opts: PrepareAuthorizationOptions,
): Promise<PreparedAuthorization> {
  const conn = connection;
  if (opts.egressTransport) {
    // `egressTransport` replaces `sign` AND host egress as one unit; no
    // credential-bearing path may run under it. Strict `!== undefined` (not
    // `!= null`): a proxy-mode Connection OMITS the field entirely.
    if (conn.credential !== undefined) {
      throw new W6WError(
        "egress_transport_conflict",
        "auth",
        "egressTransport is set; the Connection must not carry a credential.",
      );
    }
    if (conn.state === "needs_refresh") {
      throw new W6WError(
        "egress_transport_conflict",
        "auth",
        "egressTransport is set; a needs_refresh Connection cannot run the refresh hook here.",
      );
    }
  }
  switch (conn.state) {
    case "connected":
      break;
    case "pending":
      throw new W6WError(
        "connection_pending",
        "auth",
        "Connection is pending; finish the auth flow.",
      );
    case "revoked":
      throw new W6WError("connection_revoked", "auth", "Connection was revoked; reconnect.");
    case "broken":
      throw new W6WError("connection_broken", "auth", "Connection is broken; reconnect.");
    case "needs_refresh":
      break;
    default:
      throw new W6WError(
        "connection_broken",
        "auth",
        `Unknown connection state "${(conn as Connection).state}".`,
      );
  }

  if (opts.egressTransport) {
    return { authorization: { kind: "none" }, signCredential: undefined, redacted: redact(conn) };
  }

  if (opts.credentialResolver) {
    const authorization = await opts.credentialResolver.prepare({
      connection: conn,
      authKey: auth.auth.key,
      purpose: opts.purpose,
    });
    // `redact` is an explicit pick that never touches `credential`; the state
    // is then pinned to what the action sees after a (resolver-owned) refresh.
    const redacted: RedactedConnection = { ...redact(conn), state: "connected" };
    switch (authorization.kind) {
      case "none":
        return { authorization, signCredential: undefined, redacted };
      case "legacyOpaque":
        return { authorization, signCredential: authorization.credential, redacted };
      case "derived": {
        // The DerivedToken and nothing else: not the wrapper, not any extra member.
        return {
          authorization,
          signCredential: pickDerivedToken(authorization.token),
          redacted,
        };
      }
      default:
        throw credentialError(
          "provider_unsupported",
          `Credential resolver returned an unsupported authorization kind ` +
            `"${(authorization as { kind: unknown }).kind}".`,
        );
    }
  }

  // No resolver: a serviceAccount auth fails closed BEFORE anything reads
  // `conn.credential` or spawns a worker (T1.5 / R-30).
  assertServiceAccountResolver(auth);

  // Legacy path (no resolver), preserved verbatim.
  if (conn.state === "needs_refresh") {
    if (!auth.hooks.has("refresh")) {
      throw new W6WError(
        "connection_broken",
        "auth",
        "Connection needs refresh but its auth method has no `refresh` hook.",
      );
    }
    let credential: unknown;
    try {
      // `refresh` gets the old credential and an un-signed, host-mediated
      // fetch (to reach the token endpoint). On success it returns the new
      // credential; any failure transitions the connection to broken.
      credential = await runHook({
        ...hookSource(app),
        selector: { kind: "auth", key: auth.auth.key, hook: "refresh" },
        input: { credential: conn.credential },
        timeoutMs: opts.timeoutMs,
        onFetch: (req) =>
          hostFetch(app.netAllowlist, req, opts.timeoutMs, opts.redirects, opts.egressGuard),
      });
    } catch (e) {
      throw new W6WError("connection_broken", "auth", `Refresh failed: ${(e as Error).message}`);
    }
    const refreshed: Connection = { ...conn, credential, state: "connected" };
    return {
      authorization: { kind: "legacyOpaque", source: "stored", credential, sourceRevision: null },
      signCredential: credential,
      redacted: redact(refreshed),
    };
  }
  return {
    authorization: {
      kind: "legacyOpaque",
      source: "stored",
      credential: conn.credential,
      sourceRevision: null,
    },
    signCredential: conn.credential,
    redacted: redact(conn),
  };
}

/**
 * The Auth hooks whose declared input is exactly `{ credential: unknown }`.
 * `sign` is excluded (network-less by RFC); `preflight` (input `unknown`) and
 * `exchange` (input `{fields?, code?, redirectUri?}`) take other shapes.
 */
/**
 * The Auth hooks the host runs with host-mediated egress. `exchange` is among them: it receives the
 * connect form's raw `fields` (passed as the positional `credential`) and returns the credential to
 * store — the fields themselves are never stored.
 */
export type CredentialHookKind = "exchange" | "test" | "afterConnect" | "refresh" | "revoke";

const CREDENTIAL_HOOK_KINDS: readonly CredentialHookKind[] = [
  "exchange",
  "test",
  "afterConnect",
  "refresh",
  "revoke",
];

export interface RunAuthHookOptions {
  timeoutMs?: number;
  /** `InvokeOptions.redirects`, for this hook's `ctx.fetch` egress. */
  redirects?: InvokeOptions["redirects"];
  /** Private-egress guard seam (resolver / opt-out), see `private-egress.ts`. */
  egressGuard?: PublicDestinationOptions;
  onLog?: (level: string, message: string, data?: unknown) => void;
  /**
   * Signed mode (D-A3) for a provider-derived auth: `test`/`afterConnect` run with
   * `credential: null` and a `ctx.fetch` signed by the auth's networkless `sign`
   * hook from `authorization`'s derived token, under the app's allowlist. The hook
   * input is `{ credential: null }` plus exactly `binding` / `credentialDisplay`
   * when present (absent keys omitted) — nothing else is ever forwarded.
   */
  signing?: {
    authorization: ResolvedAuthorization;
    binding?: ConnectionBinding;
    credentialDisplay?: Record<string, string>;
  };
}

/**
 * Run one of an Auth method's credential-bearing lifecycle hooks — `exchange`, `test`,
 * `afterConnect`, `refresh` or `revoke` — in the same least-privilege sandbox
 * `invoke` uses, with host-mediated, allowlist-enforced egress. This is the
 * `prepareAuthorization` `needs_refresh` branch's mechanism, generalized by hook
 * name so `afterConnect` and `test` don't need their own copy.
 *
 * `sign` is refused, at runtime as well as in the `CredentialHookKind` type: it
 * is the one Auth hook whose `ctx.fetch` is removed entirely (credential
 * isolation, see rfcs/hook-runtime.md "Credential isolation") — routing it
 * through here would hand it the host-mediated egress the spec forbids it.
 */
export async function runAuthHook<T = unknown>(
  app: LoadedApp,
  auth: LoadedAuth,
  hook: CredentialHookKind,
  credential: unknown,
  opts: RunAuthHookOptions = {},
): Promise<T> {
  // Runtime guard, not just a type: a JS caller (or a TS caller casting past
  // the type) must still be refused. `sign` is network-less by RFC.
  if (!CREDENTIAL_HOOK_KINDS.includes(hook)) {
    throw new W6WError(
      "invalid_credential_hook",
      "auth",
      `Auth "${auth.auth.key}" hook "${hook}" is not a credential-bearing hook ` +
        `runAuthHook can run — "sign" is network-less by RFC and never routes through here.`,
    );
  }
  const signing = opts.signing;
  // Unsigned mode hands the positional credential to the hook; for a
  // serviceAccount auth that is the stored source payload, so refuse it before
  // any worker spawns (T1.5 / R-30). Only signed mode (derived token) may run.
  if (!signing) assertServiceAccountResolver(auth);
  if (signing) {
    // Signed mode exists for the hooks that only PROBE with the credential. A
    // `refresh`/`revoke` needs the credential source itself, which a derived
    // token is not — so they cannot run credential-less.
    if (hook !== "test" && hook !== "afterConnect") {
      throw new W6WError(
        "invalid_credential_hook",
        "auth",
        `Auth "${auth.auth.key}" hook "${hook}" cannot run in signed mode; ` +
          `only "test" and "afterConnect" can.`,
      );
    }
  }
  if (!auth.hooks.has(hook)) {
    throw new W6WError(
      "hook_not_declared",
      "auth",
      `Auth "${auth.auth.key}" does not declare hook "${hook}".`,
    );
  }
  if (signing) {
    // Checked before any worker spawns: a signed fetch needs a `sign` hook.
    if (!auth.hooks.has("sign")) {
      throw new W6WError(
        "hook_not_declared",
        "auth",
        `Auth "${auth.auth.key}" declares no "sign" hook, so hook "${hook}" cannot run signed.`,
      );
    }
    if (signing.authorization.kind !== "derived") {
      throw credentialError(
        "provider_unsupported",
        `Signed mode needs a derived authorization; got "${signing.authorization.kind}".`,
      );
    }
  }
  // Set from INSIDE our own `onFetch`, on the host side of the worker
  // boundary — the moment we observe hostFetch itself deny the request, not
  // by matching text after the fact. `runHook`'s worker boundary
  // (sandbox/run-hook.ts + worker.ts, out of scope here) forwards only an
  // Error's `.message` across `postMessage`, dropping `.code`, so a denied
  // fetch would otherwise come back re-wrapped as a generic `hook_failed`
  // indistinguishable from any other hook failure. This flag is set by code
  // we wrote, observing our own call to `hostFetch`, so it can never be
  // tripped by a hook's own unrelated error — including one that merely
  // happens to end with the same wording `hostFetch` uses.
  let deniedByAllowlist = false;
  // Signed mode: the hook's fetch goes through `signingFetch` with the derived
  // token (the pre-sign egress check and `sign` included), and the hook input
  // is rebuilt from scratch — the positional `credential` is never read.
  const doFetch = signing
    ? signingFetch(
      app,
      auth,
      pickDerivedToken(
        (signing.authorization as Extract<ResolvedAuthorization, { kind: "derived" }>).token,
      ),
      {
        timeoutMs: opts.timeoutMs,
        onLog: opts.onLog,
        redirects: opts.redirects,
        egressGuard: opts.egressGuard,
      },
      app.netAllowlist,
    )
    : (req: SignableRequest) =>
      hostFetch(app.netAllowlist, req, opts.timeoutMs, opts.redirects, opts.egressGuard);
  const hookInput: Record<string, unknown> = signing
    ? {
      credential: null,
      ...(signing.binding !== undefined ? { binding: signing.binding } : {}),
      ...(signing.credentialDisplay !== undefined
        ? { credentialDisplay: signing.credentialDisplay }
        : {}),
    }
    // `exchange` turns the connect form's fields into the credential (ExchangeHook's input).
    : hook === "exchange"
    ? { fields: credential }
    : { credential };
  try {
    return await runHook<T>({
      ...hookSource(app),
      selector: { kind: "auth", key: auth.auth.key, hook },
      input: hookInput,
      timeoutMs: opts.timeoutMs,
      onLog: opts.onLog,
      onFetch: async (req) => {
        try {
          return await doFetch(req);
        } catch (fetchErr) {
          if (fetchErr instanceof W6WError && fetchErr.code === "egress_denied") {
            deniedByAllowlist = true;
          }
          throw fetchErr;
        }
      },
    });
  } catch (err) {
    if (deniedByAllowlist && err instanceof W6WError && err.code === "hook_failed") {
      throw new W6WError("egress_denied", "auth", err.message, err.details);
    }
    throw err;
  }
}

/**
 * Execute an Action, following the Invocation RFC's resolution sequence:
 * resolve action -> prepare authorization (lifecycle gates + resolver/refresh) -> resolve
 * params -> invoke `execute` in the sandbox, signing outbound requests.
 */
export async function invoke(
  app: LoadedApp,
  invocation: Invocation,
  opts: InvokeOptions = {},
): Promise<InvokeResult> {
  // 1. Resolve Action.
  if (invocation.app !== app.manifest.id) {
    throw new W6WError(
      "unknown_app",
      "resolution",
      `Invocation targets "${invocation.app}" but this runtime loaded "${app.manifest.id}".`,
    );
  }
  const loaded = app.actions.get(invocation.action);
  if (!loaded) {
    throw new W6WError("unknown_action", "resolution", `Unknown action "${invocation.action}".`);
  }

  // 2. Resolve Connection — apply the lifecycle gates, refreshing if needed.
  const auth = opts.connection ? authFor(app, opts.connection) : undefined;
  let credential: unknown;
  let redacted: RedactedConnection | undefined;
  if (opts.connection && auth) {
    ({ signCredential: credential, redacted } = await prepareAuthorization(
      app,
      auth,
      opts.connection,
      {
        purpose: opts.connection.target ? "socket" : "invoke",
        credentialResolver: opts.credentialResolver,
        egressTransport: opts.egressTransport,
        timeoutMs: opts.timeoutMs,
        redirects: opts.redirects,
        egressGuard: opts.egressGuard,
      },
    ));
  } else if (invocation.connection) {
    throw new W6WError(
      "unknown_connection",
      "auth",
      `Invocation references connection "${invocation.connection}" but none was provided.`,
    );
  } else if (app.auths.length > 0) {
    throw new W6WError(
      "connection_required",
      "auth",
      `Action "${invocation.action}" requires a connection — the app declares auth.`,
    );
  }
  // 3. Resolve params.
  const resolved = resolveParams(loaded.definition.params ?? [], invocation.params ?? {});

  // The limit for `execute` and for each request it makes: the host's per-call override when it
  // names one (hook-runtime.md §Timeouts and cancellation), else what the Action declares, clamped
  // (action.md §Amendment — 2026-11-24), else the 30 s default. Requests share it so a slow
  // vendor answer the Action budgeted for is not cut off at the request layer's own 30 s.
  const timeoutMs = opts.timeoutMs ?? actionTimeoutMs(loaded.definition);
  const execOpts: InvokeOptions = { ...opts, timeoutMs };

  // 4. Build the signing fetch handler the action's ctx.fetch routes through.
  const { onFetch, unwrap } = withDeniedUnwrap(
    signingFetch(app, auth, credential, execOpts, app.netAllowlist, invocation.overrides),
    timeoutMs,
  );

  // 5. Open ctx.socket when, and only when, the Connection carries a target
  // AND the App declares the `socket` capability (hook-runtime.md:144-146,
  // amended by T1.1.1 — `ctx.socket` is present "only ... when the App
  // declares the socket capability ... and the Connection carries a
  // target"): real connect/TLS (target-checked, DC-3), then the auth
  // `handshake` loop (DC-1) — both before `execute()` ever runs, so the
  // action always gets an already-open, already-authenticated stream, never
  // a bare `open()` to call itself (`SocketHandle` has none). Closed in the
  // `finally` below no matter how `execute` (or opening/handshaking itself)
  // turns out, so a socket can never outlive this invocation.
  //
  // `app.manifest.capabilities?.socket` is read ONLY at this one presence
  // gate — a target-bearing Connection on an App that never declared the
  // capability fails fast as `socket_unavailable` (hook-runtime.md:319),
  // before any DNS resolution or `Deno.connect` attempt. This is a distinct
  // decision from *which* targets are allowed: it never touches, and must
  // never be threaded into, `checkTarget`/`socket.ts`'s private-range
  // predicate (DC-5 stays: capability declaration is for publish-time
  // review, not target enforcement).
  let socket: SocketSession | undefined;

  // 6. Invoke the action's `execute` in the sandbox.
  let value: unknown;
  try {
    if (opts.connection?.target) {
      if (opts.egressTransport) {
        throw new W6WError(
          "egress_transport_conflict",
          "execute",
          `egressTransport is set; Connection "${opts.connection.id}" carries a socket ` +
            `target, which cannot run under it.`,
        );
      }
      if (!app.manifest.capabilities?.socket) {
        throw new W6WError(
          "socket_unavailable",
          "execute",
          `App "${app.manifest.id}" does not declare the "socket" capability; ` +
            `Connection "${opts.connection.id}" carries a target.`,
        );
      }
      socket = await openConnectionSocket(app, auth, opts.connection.target, credential, opts);
    }
    value = await runHook({
      ...hookSource(app),
      selector: { kind: "action", key: loaded.definition.key },
      input: resolved,
      connection: redacted,
      invocation: invocation.context,
      timeoutMs,
      onLog: opts.onLog,
      ...(opts.onUsage ? { onUsage: opts.onUsage } : {}),
      onFetch,
      onSocket: socket?.onSocket,
      onFileRead: opts.onFileRead,
      onFileCreate: opts.onFileCreate,
    });
  } catch (err) {
    unwrap(err);
  } finally {
    socket?.close();
  }

  return { value };
}

// ── Trigger hook invocation ────────────────────────────────────────────────

/**
 * Run one of a trigger's lifecycle hooks in the sandbox. Auth is handled the
 * same way as for actions: the trigger sees a redacted connection; outbound
 * fetches route through the auth `sign` hook when the app declares one.
 *
 * Hook-generic: any of the `TRIGGER_HOOK_KINDS` the trigger declares (`resolveFields` goes
 * through `invokeTriggerResolveFields`, which sanitises and caps it).
 * Host callers:
 *   - registration (subscription create / publish) → "onSubscribe"
 *   - destroy (subscription delete / any dependency deleted) → "onUnsubscribe"
 *   - the HTTPS listener, per inbound call → "handleIngest" (input `raw` is the whole call)
 *   - the poll ticker, per due subscription → "poll"
 *   - the dispatcher, before starting a run → "parseOutput"
 */
export interface InvokeTriggerHookOptions extends InvokeOptions {
  triggerKey: string;
  hook: TriggerHookKind;
  input: unknown;
}

export async function invokeTriggerHook(
  app: LoadedApp,
  opts: InvokeTriggerHookOptions,
): Promise<unknown> {
  const trigger = app.triggers.get(opts.triggerKey);
  if (!trigger) {
    throw new W6WError(
      "unknown_trigger",
      "resolution",
      `Unknown trigger "${opts.triggerKey}" on app "${app.manifest.id}".`,
    );
  }
  if (!trigger.hooks.has(opts.hook)) {
    throw new W6WError(
      "hook_not_declared",
      "resolution",
      `Trigger "${opts.triggerKey}" does not declare hook "${opts.hook}".`,
    );
  }

  const auth = opts.connection ? authFor(app, opts.connection) : undefined;
  let credential: unknown;
  let redacted: RedactedConnection | undefined;
  if (opts.connection && auth) {
    ({ signCredential: credential, redacted } = await prepareAuthorization(
      app,
      auth,
      opts.connection,
      {
        purpose: "trigger",
        credentialResolver: opts.credentialResolver,
        egressTransport: opts.egressTransport,
        timeoutMs: opts.timeoutMs,
        redirects: opts.redirects,
        egressGuard: opts.egressGuard,
      },
    ));
  }
  const { onFetch, unwrap } = withDeniedUnwrap(
    signingFetch(app, auth, credential, opts),
    opts.timeoutMs,
  );

  try {
    return await runHook({
      ...hookSource(app),
      selector: { kind: "trigger", key: opts.triggerKey, hook: opts.hook },
      input: opts.input,
      connection: redacted,
      timeoutMs: opts.timeoutMs,
      onLog: opts.onLog,
      onFetch,
      onFileRead: opts.onFileRead,
      onFileCreate: opts.onFileCreate,
    });
  } catch (err) {
    unwrap(err);
  }
}

// ── resolveFields hook invocation ──────────────────────────────────────────

/**
 * Run an Action's `resolveFields` hook (the editor-time option source) in the
 * sandbox, under the same signing and egress posture as `invoke`: the hook sees
 * a redacted connection, and its `ctx.fetch` is signed by the app's `sign` hook
 * and held to `network.allow`. It is a read for an editor, so it is handed no
 * socket, file capability or request overrides.
 *
 * Capped at `RESOLVE_FIELDS_TIMEOUT_MS`: a caller may lower `opts.timeoutMs`
 * but never raise it, and the clamp also bounds host egress. Every failure of
 * the hook call itself is re-thrown in phase `resolution` (code kept), and the
 * return is sanitised as untrusted on THIS side of the boundary.
 */
export function invokeResolveFields(
  app: LoadedApp,
  actionKey: string,
  input: ResolveFieldsInput,
  opts: InvokeOptions = {},
): Promise<ResolveFieldsOutput> {
  const loaded = app.actions.get(actionKey);
  if (!loaded) {
    throw new W6WError("unknown_action", "resolution", `Unknown action "${actionKey}".`);
  }
  if (loaded.definition.resolveFields !== true) {
    throw new W6WError(
      "hook_not_declared",
      "resolution",
      `Action "${actionKey}" does not declare resolveFields.`,
    );
  }
  return runResolveFields(app, { kind: "action", key: actionKey }, input, opts);
}

/**
 * A Trigger's `resolveFields`: the options of its subscription form, run exactly as an Action's
 * (`invokeResolveFields`) — same signing and egress posture, same cap, same sanitising. Only the
 * hook it addresses differs.
 */
export function invokeTriggerResolveFields(
  app: LoadedApp,
  triggerKey: string,
  input: ResolveFieldsInput,
  opts: InvokeOptions = {},
): Promise<ResolveFieldsOutput> {
  const trigger = app.triggers.get(triggerKey);
  if (!trigger) {
    throw new W6WError("unknown_trigger", "resolution", `Unknown trigger "${triggerKey}".`);
  }
  if (!trigger.hooks.has("resolveFields")) {
    throw new W6WError(
      "hook_not_declared",
      "resolution",
      `Trigger "${triggerKey}" does not declare resolveFields.`,
    );
  }
  return runResolveFields(app, { kind: "trigger", key: triggerKey }, input, opts);
}

async function runResolveFields(
  app: LoadedApp,
  target: { kind: "action" | "trigger"; key: string },
  input: ResolveFieldsInput,
  opts: InvokeOptions,
): Promise<ResolveFieldsOutput> {
  const what = target.kind === "action" ? "Action" : "Trigger";

  const auth = opts.connection ? authFor(app, opts.connection) : undefined;
  let credential: unknown;
  let redacted: RedactedConnection | undefined;
  if (opts.connection && auth) {
    ({ signCredential: credential, redacted } = await prepareAuthorization(
      app,
      auth,
      opts.connection,
      {
        purpose: "fields",
        credentialResolver: opts.credentialResolver,
        egressTransport: opts.egressTransport,
        timeoutMs: opts.timeoutMs,
        redirects: opts.redirects,
        egressGuard: opts.egressGuard,
      },
    ));
  } else if (app.auths.length > 0) {
    throw new W6WError(
      "connection_required",
      "auth",
      `${what} "${target.key}" requires a connection — the app declares auth.`,
    );
  }

  const timeoutMs = Math.min(
    opts.timeoutMs ?? RESOLVE_FIELDS_TIMEOUT_MS,
    RESOLVE_FIELDS_TIMEOUT_MS,
  );
  const { onFetch, unwrap } = withDeniedUnwrap(
    signingFetch(app, auth, credential, { ...opts, timeoutMs }),
    timeoutMs,
  );

  let raw: unknown;
  try {
    raw = await runHook({
      ...hookSource(app),
      selector: target.kind === "action"
        ? { kind: "action", key: target.key, hook: "resolveFields" }
        : { kind: "trigger", key: target.key, hook: "resolveFields" },
      input,
      connection: redacted,
      timeoutMs,
      onLog: opts.onLog,
      onFetch,
    });
  } catch (err) {
    try {
      unwrap(err);
    } catch (e) {
      if (e instanceof W6WError) throw new W6WError(e.code, "resolution", e.message, e.details);
      throw e;
    }
  }
  return sanitizeResolveFieldsOutput(raw, input.fields);
}
