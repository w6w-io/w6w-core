/**
 * `onUsage` — a sandboxed call reports its own Worker's peak memory and thread CPU time once it
 * ends, whether it returned, threw or was killed, and never more than once.
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@^1.0.0";
import { runWorker, type SandboxUsage } from "../src/sandbox/run-hook.ts";

function dataUrl(code: string): string {
  const bytes = new TextEncoder().encode(code);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `data:text/javascript;base64,${btoa(bin)}`;
}

const APP = `
const quick = { key: "quick", execute: async () => ({ ok: true }) };
const heavy = { key: "heavy", execute: async () => {
  const big = new Uint8Array(64 * 1024 * 1024); big.fill(1);
  let x = 0; for (let i = 0; i < 4e7; i++) x += i % 7;
  return { x, len: big.length };
} };
const boom = { key: "boom", execute: async () => { throw new Error("nope"); } };
const slow = { key: "slow", execute: () => new Promise((r) => setTimeout(r, 30000)) };
export default { actions: [quick, heavy, boom, slow] };`;

const start = (key: string) => ({
  type: "start" as const,
  op: "call" as const,
  entryUrl: dataUrl(APP),
  selector: { kind: "action" as const, key },
  input: {},
  enableFetch: false,
  enableSocket: false,
  enableFile: false,
});

function collect(): { reports: SandboxUsage[]; onUsage: (u: SandboxUsage) => void } {
  const reports: SandboxUsage[] = [];
  return { reports, onUsage: (u) => reports.push(u) };
}

Deno.test("a call that returns at once still reports, exactly once", async () => {
  const { reports, onUsage } = collect();
  assertEquals(await runWorker(start("quick"), { timeoutMs: 20_000, onUsage }), { ok: true });
  assertEquals(reports.length, 1);
  assert(reports[0].memoryBytes > 0);
  assert(typeof reports[0].cpuMs === "number" && reports[0].cpuMs >= 0);
});

Deno.test("peak memory counts the Worker's own allocations; CPU its own work", async () => {
  const quick = collect();
  await runWorker(start("quick"), { timeoutMs: 20_000, onUsage: quick.onUsage });
  const heavy = collect();
  await runWorker(start("heavy"), { timeoutMs: 20_000, onUsage: heavy.onUsage });
  const [q, h] = [quick.reports[0], heavy.reports[0]];
  assert(h.memoryBytes - q.memoryBytes >= 60 * 1024 * 1024, `${h.memoryBytes} vs ${q.memoryBytes}`);
  assert((h.cpuMs ?? 0) > (q.cpuMs ?? 0), `${h.cpuMs} vs ${q.cpuMs}`);
});

Deno.test("a thrown error and a timeout report too", async () => {
  const boom = collect();
  await assertRejects(() => runWorker(start("boom"), { timeoutMs: 20_000, onUsage: boom.onUsage }));
  assertEquals(boom.reports.length, 1);
  const slow = collect();
  await assertRejects(() => runWorker(start("slow"), { timeoutMs: 3000, onUsage: slow.onUsage }));
  assertEquals(
    slow.reports.length,
    1,
    "the 20 ms reporter sampled before the kill (3 s covers a loaded boot)",
  );
});

Deno.test("a throwing observer never changes the call's result", async () => {
  const r = await runWorker(start("quick"), {
    timeoutMs: 20_000,
    onUsage: () => {
      throw new Error("observer");
    },
  });
  assertEquals(r, { ok: true });
});
