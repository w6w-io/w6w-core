/**
 * Host side of the sandbox. Spawns a Deno Worker with a least-privilege
 * permission set, sends a start message, services any proxied `ctx.fetch`
 * calls, enforces a timeout, and resolves with the worker's result.
 *
 * Every worker is spawned with NO network permission. Network happens only on
 * the trusted host, via the `onFetch` callback the caller supplies — that is
 * where the egress allowlist is enforced and where `sign` runs.
 */
import type { FileRef, InvocationContext, RedactedConnection, SignableRequest } from "@w6w/types";
import { REAUTH_REQUIRED } from "@w6w/types";
import { W6WError } from "../errors.ts";
import type { ExecCode } from "../loader.ts";
import { describeExecNode } from "./node-describe.ts";
import type {
  DescribedApp,
  HostMessage,
  Selector,
  SocketRequest,
  SocketResult,
  WireResponse,
  WorkerMessage,
} from "./protocol.ts";

const NO_NET_PERMS = {
  net: false as const,
  env: false as const,
  write: false as const,
  run: false as const,
  ffi: false as const,
  sys: false as const,
  import: false as const,
};

/**
 * Exported (it was module-private before this node) so a test can call
 * `runWorker` below directly with its own hand-built `start` message —
 * the only way to exercise the `onSocket`-absent guard, since `runHook`'s
 * own derivation ties `enableSocket` to `onSocket`'s presence 1:1.
 */
/**
 * One sandboxed call's resource use, as its own Worker reported it: the isolate's peak
 * heap + external (ArrayBuffer) bytes, and the Worker thread's CPU time (user + system). Both are
 * this Worker's alone — not the process's, which every concurrent call shares. Observability
 * only: the numbers come from inside the sandbox, so an app can under-report its own use (the
 * memory cap's RSS backstop does not rely on them).
 */
export interface SandboxUsage {
  memoryBytes: number;
  /** Absent where the runtime cannot read a thread's CPU time. */
  cpuMs?: number;
}

export interface WorkerRunOptions {
  /**
   * Read scope for an `entryPath` (dir) start. IGNORED for an `entryUrl` (exec) start,
   * whose Worker never gets read permission — see `workerReadPermission`.
   */
  readScope?: string | string[];
  timeoutMs?: number;
  /** Per-Worker memory cap in MiB (see `memoryLimitMb`). Default: `W6W_APP_MEMORY_MB`, else 1024. */
  memoryLimitMb?: number;
  onLog?: (level: string, message: string, data?: unknown) => void;
  /**
   * What the call used, reported once when its Worker ends (result, error, timeout or memory
   * kill) — omitted when the Worker never reported. See {@link SandboxUsage}.
   */
  onUsage?: (usage: SandboxUsage) => void;
  /**
   * Called before a Worker that failed to load its own modules (an OS error while importing,
   * before the host serviced anything) is started again. Default: a `console.warn`.
   */
  onBootRetry?: (attempt: number, message: string) => void;
  onFetch?: (request: SignableRequest) => Promise<WireResponse>;
  /**
   * Host-mediated socket proxy, servicing the worker's `ctx.socket` calls.
   * Absent, exactly like `onFetch`: every socket op the worker asks for
   * fails (never hangs, never silently no-ops) instead of reaching a real
   * socket the caller never agreed to open. Opening the actual OS
   * connection is this callback's owner's job (T1.2.2) — this seam only
   * proxies write/read/close to whatever the caller supplies.
   */
  onSocket?: (request: SocketRequest) => Promise<SocketResult>;
  /**
   * Resolve a `FileRef.id` (or a bare ref id string) to its bytes, host-side.
   * `ctx.file.read` proxies through this. Both `onFileRead` and `onFileCreate`
   * must be supplied for the sandbox's `ctx.file` to be enabled at all — a
   * conforming host implements the whole two-method capability or none of it
   * (DC-3), never half.
   */
  onFileRead?: (refId: string) => Promise<{ ref: FileRef; bytes: Uint8Array }>;
  /** Store bytes and mint a `FileRef`, host-side. `ctx.file.create` proxies through this. */
  onFileCreate?: (
    input: { bytes: Uint8Array; contentType: string; filename: string },
  ) => Promise<FileRef>;
}

const dataUrls = new WeakMap<ExecCode, string>();

/** `data:` URL for exec code: base64 of the UTF-8 bytes (never `btoa(code)`), memoised per object. */
function execDataUrl(code: ExecCode): string {
  let url = dataUrls.get(code);
  if (url === undefined) {
    const bytes = new TextEncoder().encode(code.code);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    url = `data:text/javascript;base64,${btoa(bin)}`;
    dataUrls.set(code, url);
  }
  return url;
}

const EXEC_URL_PREFIX = "data:text/javascript;base64,";

/**
 * Per-Worker memory cap, MiB. Research (Deno 2.8.2): `new Worker` accepts no
 * `resourceLimits` equivalent, and `--v8-flags=--max-old-space-size` is
 * process-wide (it would cap the host too, and a breach aborts the whole
 * process rather than one Worker). What enforces: a host-side watchdog that
 * `terminate()`s the Worker once the isolate's own heap+external bytes (posted
 * by a reporter prelude, see WORKER_ENTRY_URL) pass the cap. Process RSS is NOT
 * the primary signal: it is shared, and the parallel test suite (one process,
 * hundreds of Workers) tripped a 1024 MiB RSS cap on trivial hooks. RSS growth
 * stays as a 4x backstop (+ peer slack) against an app that forges/starves reports.
 * Default 1024 MiB; first-party pack apps measured <=113 MiB (tests/pack-sanity.test.ts).
 * KNOWN LIMIT (measured 2.8.2): `terminate()` is honoured only when the Worker
 * returns to its event loop; a purely synchronous / microtask-only allocation
 * loop is not interrupted and needs process-level isolation. Measured with a
 * 256 MiB cap: the call rejects with `memory_limit_exceeded` after ~94 ms, but
 * the Worker thread keeps allocating (host RSS 336 MiB -> ~5 GiB within 1 s), so
 * the host can still be OOM-killed. Same limit applies to `hook_timeout`.
 * No in-process fix exists on Deno 2.8.2 (no thread kill, no resourceLimits).
 * Override with host env `W6W_APP_MEMORY_MB` (positive number).
 */
export const DEFAULT_APP_MEMORY_MB = 1024;
const MEMORY_SAMPLE_MS = 20;
// RSS is process-wide, so N Workers alive together inflate each other's growth (each isolate
// costs ~50-100 MiB: measured, a parallel suite tripped the 1024 MiB default with trivial
// hooks). The watchdog therefore allows this much slack per OTHER live Worker it has seen.
const PEER_SLACK_MB = 128;
// The reporter module runs first in the Worker (static imports evaluate before the app code is
// ever loaded) and posts that isolate's own heap + external (ArrayBuffer) bytes every sample.
// Per-isolate, so peers' allocations do not count against this Worker. Inside a Worker
// `Deno.memoryUsage()` heapTotal/external are that isolate's (measured: a 200 MiB typed-array
// allocation moves external 0 -> 200 MiB while the host RSS is shared).
const WORKER_ENTRY_URL = "data:text/javascript;charset=utf-8," + encodeURIComponent(
  `const mu=Deno.memoryUsage.bind(Deno);const post=self.postMessage.bind(self);` +
    `const pr=globalThis.process;` +
    `const tc=typeof pr?.threadCpuUsage==="function"?pr.threadCpuUsage.bind(pr):null;` +
    `setInterval(()=>{const m=mu();const c=tc?tc():null;` +
    `post({type:"mem",mb:(m.heapTotal+m.external)/1048576,...(c?{cpuUs:c.user+c.system}:{})})},${20});` +
    `import ${JSON.stringify(import.meta.resolve("./worker.ts"))};`,
);
let liveWorkers = 0;

export function memoryLimitMb(override?: number): number {
  if (override !== undefined && override > 0) return override;
  let raw: string | undefined;
  try {
    raw = Deno.env.get("W6W_APP_MEMORY_MB");
  } catch {
    raw = undefined;
  }
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_APP_MEMORY_MB;
}

/**
 * THE sink for the Worker's read permission. An `entryUrl` start (exec code) gets
 * `false` — any `readScope` is ignored, and the URL must be a `data:` module so
 * nothing on disk is ever imported; an `entryPath` start gets exactly the supplied scope(s).
 */
function workerReadPermission(
  start: HostMessage,
  readScope: string | string[] | undefined,
): false | string[] {
  if (start.type !== "start") throw new Error("runWorker: first message must be a start message.");
  if (start.entryUrl !== undefined) {
    if (!start.entryUrl.startsWith(EXEC_URL_PREFIX)) {
      throw new W6WError(
        "hook_crashed",
        "execute",
        `Refusing to spawn: entryUrl must begin "${EXEC_URL_PREFIX}".`,
      );
    }
    return false;
  }
  if (typeof start.entryPath !== "string" || !readScope) {
    throw new W6WError(
      "hook_crashed",
      "execute",
      "Refusing to spawn: an entryPath start requires a readScope.",
    );
  }
  return typeof readScope === "string" ? [readScope] : readScope;
}

/**
 * Spawn a sandbox worker, drive one start message to completion, return its
 * result. Exported (alongside the convenience wrappers below) because
 * `describeApp` already needs to hand-build a `start` message directly —
 * and so does a test proving the `onSocket`-absent guard is live: `runHook`
 * always derives `enableSocket` from `!!opts.onSocket`, so nothing through
 * that convenience wrapper can ever decouple the two; only a caller driving
 * `runWorker` directly can construct that scenario.
 */
export function runWorker<T>(start: HostMessage, opts: WorkerRunOptions): Promise<T> {
  // Decided here, host-side, from the start message alone — never from a caller option.
  // Synchronous on purpose: a refused start throws before anything is spawned.
  const read = workerReadPermission(start, opts.readScope);
  const attempt = async (n: number): Promise<T> => {
    try {
      return await runWorkerOnce<T>(start, opts, read);
    } catch (err) {
      if (!bootFailures.has(err as Error) || n >= BOOT_ATTEMPTS) throw err;
      const message = (err as Error).message;
      if (opts.onBootRetry) opts.onBootRetry(n, message);
      else console.warn(`[sandbox] worker failed to load (attempt ${n}), retrying: ${message}`);
      await new Promise((r) => setTimeout(r, BOOT_RETRY_DELAY_MS * n));
      return attempt(n + 1);
    }
  };
  return attempt(1);
}

/**
 * A Worker that dies while its own module graph is still loading — Deno reports
 * `Import 'file:///…/types/src/x.ts' failed. 0: Bad file descriptor (os error 9)` — never
 * ran a line of the app and never reached the host, so starting it again is free of side
 * effects. Production (Cloud Run) hits this transiently on a fresh Worker's file reads; the
 * same Worker started again succeeds. Only a failure that arrived before the host serviced ANY
 * effectful message (fetch, socket, file, result) is marked; a timeout, a memory kill, or an
 * app's own thrown error never is.
 */
const bootFailures = new WeakSet<Error>();
const BOOT_ATTEMPTS = 3;
const BOOT_RETRY_DELAY_MS = 50;
const BOOT_FAILURE = /^Import '[^']*' failed\b|\(os error \d+\)/;
const APP_IMPORT_OS_FAILURE = /Import '[^']*' failed[\s\S]*\(os error \d+\)/;

function runWorkerOnce<T>(
  start: HostMessage,
  opts: WorkerRunOptions,
  read: false | string[],
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  /** Set once the host services anything but a memory report — from then on, never retried. */
  let engaged = false;

  const capMb = memoryLimitMb(opts.memoryLimitMb);
  const baseRss = Deno.memoryUsage().rss;
  let reportedMb = 0;
  // `onUsage`'s figures: the highest memory report, the latest CPU one (it only grows).
  let peakMb = -1;
  let cpuUs: number | undefined;
  let usageReported = false;
  const reportUsage = () => {
    if (usageReported || peakMb < 0 || !opts.onUsage) return;
    usageReported = true;
    try {
      opts.onUsage({
        memoryBytes: Math.round(peakMb * 1048576),
        ...(cpuUs !== undefined ? { cpuMs: Math.round(cpuUs) / 1000 } : {}),
      });
    } catch { /* an observer's failure is not the call's */ }
  };
  liveWorkers++;
  let peakPeers = liveWorkers - 1;
  let worker: Worker;
  try {
    worker = new Worker(WORKER_ENTRY_URL, {
      type: "module",
      // @ts-ignore: `deno` worker options are Deno-specific, not in lib.dom.
      deno: { permissions: { read, ...NO_NET_PERMS } },
    });
  } catch (e) {
    liveWorkers--; // the matching decrement lives in result.finally, never attached on a throw
    throw e;
  }

  const result = new Promise<T>((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      clearInterval(watchdog);
      worker.terminate();
      reportUsage();
      reject(new W6WError("hook_timeout", "execute", `Worker timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    const watchdog = setInterval(() => {
      const grownMb = (Deno.memoryUsage().rss - baseRss) / 1048576;
      peakPeers = Math.max(peakPeers, liveWorkers - 1);
      // Primary: the Worker's own isolate. Backstop (an app that forges or starves the reports):
      // process RSS growth, with a wide margin because RSS is shared with every peer.
      if (reportedMb > capMb || grownMb > 4 * capMb + peakPeers * PEER_SLACK_MB) {
        clearInterval(watchdog);
        clearTimeout(timer);
        worker.terminate();
        reportUsage();
        reject(
          new W6WError(
            "memory_limit_exceeded",
            "execute",
            `Worker exceeded the ${capMb} MiB memory limit.`,
          ),
        );
      }
    }, MEMORY_SAMPLE_MS);

    const finish = (fn: () => void) => {
      clearTimeout(timer);
      clearInterval(watchdog);
      worker.terminate();
      reportUsage();
      fn();
    };

    worker.onmessage = async (e: MessageEvent) => {
      if ((e.data as { type?: string })?.type === "mem") {
        const report = e.data as { mb?: number; cpuUs?: number };
        const mb = Number(report.mb);
        if (Number.isFinite(mb)) {
          reportedMb = mb;
          if (mb >= 0 && mb > peakMb) peakMb = mb;
        }
        const cpu = Number(report.cpuUs);
        if (report.cpuUs !== undefined && Number.isFinite(cpu) && cpu >= 0) cpuUs = cpu;
        return;
      }
      const msg = e.data as WorkerMessage;
      if (msg.type !== "log" && msg.type !== "error") engaged = true;
      switch (msg.type) {
        case "log":
          opts.onLog?.(msg.level, msg.message, msg.data);
          return;
        case "fetch": {
          if (!opts.onFetch) {
            worker.postMessage({ type: "fetch-error", id: msg.id, message: "fetch unavailable" });
            return;
          }
          // ROUND 2 / B3: `worker.ts` runs in the SAME Deno Worker realm as
          // the untrusted app module, so its own `instanceof`/`ArrayBuffer.
          // isView` checks resolve against globals that module can rewrite
          // (a fake-branded Uint8Array, a hijacked Symbol.hasInstance) — not
          // a boundary. This is the one point running on the value AFTER it
          // has crossed `structuredClone`, in the host realm the app cannot
          // reach or rewrite, so it is where DC-5's binary-safe body contract
          // is actually enforced before a forged value can reach `onFetch`
          // (and, downstream, the credential-bearing `sign` hook).
          const b = msg.request.body;
          if (
            !(b == null || typeof b === "string" ||
              (ArrayBuffer.isView(b) && b instanceof Uint8Array))
          ) {
            worker.postMessage({
              type: "fetch-error",
              id: msg.id,
              message: "malformed fetch body",
            });
            return;
          }
          try {
            const response = await opts.onFetch(msg.request);
            worker.postMessage({ type: "fetch-response", id: msg.id, response });
          } catch (err) {
            worker.postMessage({
              type: "fetch-error",
              id: msg.id,
              message: (err as Error)?.message ?? String(err),
            });
          }
          return;
        }
        case "socket-write": {
          if (!opts.onSocket) {
            worker.postMessage({
              type: "socket-write-error",
              id: msg.id,
              message: "socket unavailable",
            });
            return;
          }
          try {
            await opts.onSocket({ op: "write", bytes: msg.bytes });
            worker.postMessage({ type: "socket-write-response", id: msg.id });
          } catch (err) {
            worker.postMessage({
              type: "socket-write-error",
              id: msg.id,
              message: (err as Error)?.message ?? String(err),
            });
          }
          return;
        }
        case "socket-read": {
          if (!opts.onSocket) {
            worker.postMessage({
              type: "socket-read-error",
              id: msg.id,
              message: "socket unavailable",
            });
            return;
          }
          try {
            const result = await opts.onSocket({ op: "read", max: msg.max });
            const bytes = result.op === "read" ? result.bytes : null;
            worker.postMessage({ type: "socket-read-response", id: msg.id, bytes });
          } catch (err) {
            worker.postMessage({
              type: "socket-read-error",
              id: msg.id,
              message: (err as Error)?.message ?? String(err),
            });
          }
          return;
        }
        case "socket-close": {
          if (!opts.onSocket) {
            worker.postMessage({
              type: "socket-close-error",
              id: msg.id,
              message: "socket unavailable",
            });
            return;
          }
          try {
            await opts.onSocket({ op: "close" });
            worker.postMessage({ type: "socket-close-response", id: msg.id });
          } catch (err) {
            worker.postMessage({
              type: "socket-close-error",
              id: msg.id,
              message: (err as Error)?.message ?? String(err),
            });
          }
          return;
        }
        case "file-read": {
          if (!opts.onFileRead) {
            worker.postMessage({ type: "file-error", id: msg.id, message: "file unavailable" });
            return;
          }
          // ROUND 2 / B3: the actual boundary for A3's "onFileRead receives
          // only the id string" — see the fetch case's comment above for why
          // it cannot live in `worker.ts`. A getter-based TOCTOU (`isFileRef`
          // reads `.id` once, sees a string; a second read sees an object)
          // defeats any worker-side check because both reads happen in the
          // same realm as the getter itself; `msg.ref` here is the value
          // AFTER `structuredClone`, which evaluates a getter exactly once
          // and freezes the result, so there is no second read left to lie to.
          if (typeof msg.ref !== "string") {
            worker.postMessage({ type: "file-error", id: msg.id, message: "malformed file-read" });
            return;
          }
          try {
            const { ref, bytes } = await opts.onFileRead(msg.ref);
            worker.postMessage({ type: "file-read-response", id: msg.id, ref, bytes });
          } catch (err) {
            worker.postMessage({
              type: "file-error",
              id: msg.id,
              message: (err as Error)?.message ?? String(err),
            });
          }
          return;
        }
        case "file-create": {
          if (!opts.onFileCreate) {
            worker.postMessage({ type: "file-error", id: msg.id, message: "file unavailable" });
            return;
          }
          // ROUND 2 / B3: the actual boundary for A3's "onFileCreate
          // receives a real Uint8Array" — a fake-branded object
          // (`Object.create(Uint8Array.prototype)`) passes a same-realm
          // `instanceof Uint8Array` inside the worker but has no
          // `[[ViewedArrayBuffer]]` slot, so it arrives here (past
          // `structuredClone`) as a plain object — `ArrayBuffer.isView`
          // (checked FIRST, on the internal slot, not the prototype chain)
          // correctly reports `false` for it, closing the hole a worker-side
          // `instanceof` check alone could not.
          if (!ArrayBuffer.isView(msg.bytes) || !(msg.bytes instanceof Uint8Array)) {
            worker.postMessage({
              type: "file-error",
              id: msg.id,
              message: "malformed file-create",
            });
            return;
          }
          try {
            const ref = await opts.onFileCreate({
              bytes: msg.bytes,
              contentType: msg.contentType,
              filename: msg.filename,
            });
            worker.postMessage({ type: "file-create-response", id: msg.id, ref });
          } catch (err) {
            worker.postMessage({
              type: "file-error",
              id: msg.id,
              message: (err as Error)?.message ?? String(err),
            });
          }
          return;
        }
        case "result":
          finish(() => resolvePromise(msg.value as T));
          return;
        case "error":
          // A hook that says the user must sign in again (`ReauthRequiredError`, or any error whose
          // `code` is `reauth_required`) is its own typed failure; every other one is `hook_failed`,
          // its well-formed `code` (if any) kept in `details`.
          {
            const err = msg.error.code === REAUTH_REQUIRED
              ? new W6WError(REAUTH_REQUIRED, "auth", msg.error.message, msg.error)
              : new W6WError("hook_failed", "execute", msg.error.message, msg.error);
            // The app's own module failing to READ (an OS error on import) is the same
            // transient boot failure, reported through the worker instead of as a crash.
            if (!engaged && APP_IMPORT_OS_FAILURE.test(msg.error.message ?? "")) {
              bootFailures.add(err);
            }
            finish(() => reject(err));
          }
          return;
      }
    };

    worker.onerror = (e: ErrorEvent) => {
      e.preventDefault();
      const err = new W6WError("hook_crashed", "execute", e.message || "Worker crashed.");
      if (!engaged && BOOT_FAILURE.test(e.message ?? "")) bootFailures.add(err);
      finish(() => reject(err));
    };

    worker.postMessage(start);
  });
  return result.finally(() => {
    liveWorkers--;
  });
}

export type RunHookOptions =
  & Omit<WorkerRunOptions, "readScope">
  & HookSourceOptions
  & RunHookFields;

/** Where the code is: a dir (path + read scope) or exec code (`data:` URL, read-less). */
export type HookSourceOptions = { entryPath: string; readScope: string | string[] } | {
  code: ExecCode;
};

interface RunHookFields {
  /** Which callable inside the exported app object to run. */
  selector: Selector;
  /** Value passed as the call's first argument. */
  input: unknown;
  /** Redacted connection exposed via `ctx.connection`. Never the credential. */
  connection?: RedactedConnection | unknown;
  /** Read-only invocation metadata exposed via `ctx.invocation`. */
  invocation?: InvocationContext;
}

function entryRef(src: HookSourceOptions): { entryPath: string } | { entryUrl: string } {
  return "code" in src ? { entryUrl: execDataUrl(src.code) } : { entryPath: src.entryPath };
}

/** Import the entry module in the sandbox and call a located function. */
export function runHook<T = unknown>(opts: RunHookOptions): Promise<T> {
  return runWorker<T>({
    type: "start",
    op: "call",
    ...entryRef(opts),
    selector: opts.selector,
    input: opts.input,
    connection: opts.connection,
    invocation: opts.invocation,
    enableFetch: !!opts.onFetch,
    enableSocket: !!opts.onSocket,
    enableFile: !!(opts.onFileRead && opts.onFileCreate),
  }, opts);
}

/** Import the entry module in the sandbox and extract its serializable app config. */
export function describeApp(
  entryPath: string,
  readScope: string | string[],
  timeoutMs?: number,
): Promise<DescribedApp> {
  return runWorker<DescribedApp>(
    { type: "start", op: "describe-app", entryPath },
    { readScope, timeoutMs },
  );
}

/**
 * Import exec code (a `data:` module, read-less Worker) and extract its serializable app config.
 *
 * Without a `Deno` global (Node) there is no permission sandbox to spawn: the code is described
 * in a `node:worker_threads` Worker instead ({@link describeExecNode} — an isolate with a timeout
 * and heap cap, NOT a sandbox). Under Deno this is unchanged: the read-less, net-less Worker.
 */
export function describeExec(code: string, timeoutMs?: number): Promise<DescribedApp> {
  if ((globalThis as { Deno?: unknown }).Deno === undefined) {
    return describeExecNode(
      execDataUrl({ kind: "exec", sha256: "", code }),
      timeoutMs ?? 30_000,
      memoryLimitMb(),
    );
  }
  return runWorker<DescribedApp>(
    {
      type: "start",
      op: "describe-app",
      entryUrl: execDataUrl({ kind: "exec", sha256: "", code }),
    },
    { timeoutMs },
  );
}
