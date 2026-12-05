# RFC: Engine

**Status:** Draft **Author:** Segev Shmueli **Date:** 2026-07-04

## Summary

The **Engine** is the component that executes a [Workflow](./workflow.md) against a live
[`WorkflowContext`](./workflow.md#host-contract--workflowcontext), turning a `Workflow` definition +
trigger event into a `RunResult`. This RFC defines the contract any engine implementation MUST
satisfy for a workflow to be portable across engines — planning, checkpoint, retry, control-action
interpretation, replay — and pins the **canonical control set** every conforming engine natively
implements. It also draws the line between what the engine owns and what the host owns (via
`WorkflowContext`), so multiple engines can coexist without fragmenting the workflow language.

## Motivation

The workflow definition is portable. Its execution should be too. Different implementors have
legitimately different execution models:

- **Reference:** in-process sequential, single node, Postgres checkpoints.
- **Serverless partner:** each step is a Lambda; state in DynamoDB; fan-out via SQS.
- **Streaming partner:** engine consumes a Kafka topic; state hydrated from a KTable.
- **Distributed partner:** Temporal-style workers with sticky routing.

All of these can consume the **same** `Workflow` and produce the **same** `RunState`. What differs
is _how they get there_. Absent a shared engine contract, each partner's engine becomes a de facto
fork of the language — a workflow authored for one engine won't run on another because subtle
interpretations diverge. This RFC pins the invariants that make cross-engine portability real,
without prescribing implementation.

## Goals

- Define the **engine contract** — inputs, outputs, side effects — that every implementation
  satisfies.
- Pin the **canonical control set** (`if`, `foreach`, `parallel`, `wait`) with exact interpretation
  semantics so control-driven workflows behave identically across engines.
- State **conformance invariants** (planning determinism, checkpoint durability, retry
  classification, replay determinism) mapped to a test fixtures package hosts run against.
- Draw the **engine ↔ host boundary** clearly enough that a partner can implement one without
  touching the other.
- Enable **multi-engine ecosystems** — the reference engine is one implementation, not the only one.

## Non-Goals

- **Prescribing an execution model.** Sequential, parallel, distributed, serverless — all
  conforming.
- **Prescribing state storage.** Postgres, DynamoDB, an in-memory map — all fine. The contract is
  `state.checkpoint` returns after durable commit; where "durable" lives is host business.
- **Prescribing wire protocols.** Engines that run in a different process from the host use whatever
  transport they like (HTTP, gRPC, in-process). The `WorkflowContext` interface abstracts it.
- **Extending the control set beyond the canonical four.** Partner control actions are a future
  extension (`extensions.md`, TBD).
- **Workflow versioning at runtime.** A running engine sees a resolved `Workflow` definition; how
  the definition is fetched, cached, or hot-reloaded is a host concern.

## Concept

The engine is a **pure function of `(Workflow, RunSeed, WorkflowContext)` to `RunResult`** — with
the seam that all side effects flow through `WorkflowContext`. Everything else the engine does is
deterministic given its inputs and the observed outputs of `context.invoke` and
`context.state.load`.

- **`Workflow`** — the definition (see [Workflow RFC](./workflow.md)).
- **`RunSeed`** — the inputs that seed a run:
  `{ runId, workflowId, trigger, variables, resumeFromRunId? }`.
- **`WorkflowContext`** — the host abstraction. The engine touches the outside world ONLY through
  it.
- **`RunResult`** — `{ runId, status, output?, error?, state }`.

Given the same `(Workflow, RunSeed)` and a deterministic replay of `context.invoke` /
`context.state` responses, two conforming engines produce the same `RunResult`. That's what makes
workflows portable.

The engine owns:

- **Planning** — validating and ordering the graph.
- **Control interpretation** — the canonical control set is native; unknown control actions raise
  `unknown_control`.
- **Expression evaluation** — resolving `with` markers against the run scope (delegated to
  `@w6w/expr`).
- **Retry decisions** — applying step `retry` policy and honoring runtime retryability
  classification.
- **On-error routing** — deciding where a failed step goes once retries exhaust. An authored **error
  edge** (`Edge.when: "error"`) is the higher-precedence decision and overrides the step's policy;
  only a step with no error edge falls back to `onError` (`fail` vs. `continue` vs.
  `continue-record`). See [Error routing](#error-routing--failure-conditioned-edges-edgewhen).
- **Replay logic** — using recorded `StepExecution.output` for previously-completed steps.
- **Cancellation** — checking `context.signal` between steps.

The host owns:

- **Registering + resolving apps** — so `context.invoke` can dispatch to the right action.
- **Credentials + Connections** — the engine never sees a credential or a connection, and performs
  no decryption: an at-rest secret envelope passes through it untouched and the host decrypts it
  around `invoke`. Named-secret **plaintext** is the one thing the host does hand the engine —
  injected into `RunScope.secrets` for dedicated `secret` parts only, and excluded from the generic
  data root every expression evaluates against (see
  [Workflow RFC — the multipart expression envelope and the `render` part kind](./workflow.md#amendment--2026-08-11-the-multipart-expression-envelope-exprvalue-and-the-render-part-kind-f-3)).
- **State persistence** — `context.state.checkpoint / load`.
- **Scheduling** — `context.schedule` for `wait`.
- **Queuing** — `context.queue` for fan-out under `parallel` when distributed.
- **Trigger delivery** — [Trigger manager](./trigger.md#host-contract--triggermanager) hands a
  normalized event to the engine as `RunSeed`.
- **Observability** — routing `context.log` lines to the sink of choice.

## Engine contract

```ts
export interface Engine {
  /**
   * Run a workflow to completion, or until it suspends (see wait / queue).
   * The returned RunResult reflects the terminal `state` or the state at the
   * point of suspension.
   */
  run(input: {
    workflow: Workflow;
    seed: RunSeed;
    context: WorkflowContext;
  }): Promise<RunResult>;

  /**
   * Resume a suspended run — from a `wait` scheduled fire, a queue callback,
   * or a crash-recovery path. The engine loads state via `context.state.load`,
   * verifies it's resumable, and continues.
   */
  resume(input: {
    runId: string;
    resumeToken?: string; // matches the token given to context.schedule
    context: WorkflowContext;
    /** Optional: an already-loaded Workflow. Otherwise the host provides it via context. */
    workflow?: Workflow;
  }): Promise<RunResult>;

  /**
   * Reconstruct a completed run without invoking actions. Used by editors,
   * audits, and partial re-execution ("continue from step X with new params").
   */
  replay(input: {
    runId: string;
    context: WorkflowContext;
    /** If provided, the engine re-executes only steps at or downstream of this id. */
    from?: string;
  }): Promise<RunResult>;
}

export interface RunSeed {
  runId: string;
  workflowId: string;
  trigger: RunTrigger; // "manual" | "schedule" | "webhook" | "replay"
  variables: Record<string, unknown>;
  /** Event payload — populated when trigger === "webhook" (from Trigger dispatcher). */
  event?: unknown;
  /** Present when the seed is a crash-resume; engine calls context.state.load(seed.runId). */
  resumeFromRunId?: string;
}
```

`Engine` is intentionally the minimum surface. Everything an engine needs from outside is either in
`input` or accessed through `context`. Additional convenience methods (`cancel`, `pause`) are
host-level operations layered on top — they mutate state via `context.state` and rely on the
engine's next `run` / `resume` call to observe the change.

### Error routing — failure-conditioned edges (`Edge.when`)

> **Additive (2026-07-29).** Routing a step's **failure** along an edge. It is neither a new control
> nor a new host primitive: it reads one new optional field, `Edge.when` (see
> [Workflow RFC · Amendment 2026-07-29](./workflow.md#amendment--2026-07-29-failure-conditioned-edges-edgewhen)),
> and decides it with the engine's existing edge-skip propagation and plan-time cycle rejection.
> Conformance invariant 9; fixture tag `error-routing`.

Routing a step's **outcome** onto its outgoing edges is the engine's responsibility, and it is the
same responsibility for success and for failure. `Edge.when` is `"success"` (the default, and the
meaning of every edge authored before this amendment) or `"error"`.

**Semantics:** when a step reaches a terminal status, the engine activates the outgoing edges whose
`when` matches the outcome — `"success"` on `succeeded`, `"error"` on `failed` — and marks the
step's remaining outgoing edges **skipped**. Skipped edges propagate exactly as they already do for
the unmatched branch of `@w6w/control` · `if`: a step is skipped, and records `status: "skipped"`,
only when it has at least one incoming edge and **every** incoming edge is skipped. The engine keys
a skipped edge by `(from, to, when)`, so a success edge and an error edge between the same pair of
steps are distinct keys; a step that is the target of both therefore runs **exactly once**, on
whichever path is live.

**An unmatched `if` skips every outgoing edge.** [`@w6w/control` · `if`](#w6wcontrol--if) whose
`condition` evaluates false treats **all** of its outgoing edges as skipped, error edges included —
even though the step itself ends `succeeded`, which is why the generic outcome rule above must not
be read as activating that step's success edges. The two rules do not conflict, because marking an
edge skipped is **additive**: a routing decision may only add edges to the skipped set, and an edge
once marked skipped is **never undone**. An engine that implements the success/error split by
_replacing_ the skipped set rather than adding to it silently breaks `if`.

**Precedence.** A step that declares at least one outgoing `when: "error"` edge routes its failure
down that edge and the run continues; the step's `onError` is **not** consulted for that step. A
step with no error edge is unchanged — `onError` (`fail` / `continue` / `continue-record`) decides,
after retries exhaust, as before.

**Ordering against retry.** The error edge is taken only when the step is finally `failed` — after
`retry` is exhausted or the error is classified non-retryable (invariant 3 is unaffected). Step
kinds that run no retry loop (`@w6w/call` and `@w6w/control` steps) take their error edge on the
first failure.

**Scope.** Every [StepError](./workflow.md#steperror) `phase` routes — `"resolution"`, `"auth"`,
`"execute"`, `"output"` alike. Error edges belong to the **main** graph only: sub-block steps
(`foreach.body`, `parallel.branches`, an `if` branch block) do not participate in main-graph edge
routing, and a main-graph edge touching one is already rejected at plan time. Error edges are
ordinary DAG edges, so a cycle — routing a failure back to an earlier step — is rejected at plan
time in v1.

**Terminal status:** a run whose failed step routed down an error edge, and whose error branch then
completed, ends `succeeded`, with the failed step's `StepExecution` retained in `RunState.steps`
(`status: "failed"`, `error` populated).

**Failure modes:** a `when` value outside the enum raises `param_invalid` at load time, never at run
time.

## Canonical controls

Every conforming engine natively interprets the four control actions listed here. A workflow that
uses only these controls + regular actions runs on every conforming engine unchanged.

Canonical control actions live in the first-party `@w6w/control` app. Their `(appId, key)` identity
is what the engine matches to a semantic — an unknown control action raises `unknown_control` at
plan time.

### `@w6w/control` · `if`

Runs the downstream branch only when `condition` evaluates true.

**Params:**

| Key         | Type    | Required | Description                         |
| ----------- | ------- | -------- | ----------------------------------- |
| `condition` | boolean | ✅       | Result of an expression evaluation. |

**Semantics:** the engine evaluates `condition`. If truthy, downstream steps (per the graph) run
normally; if falsy, all edges outgoing from this step are treated as **skip** — steps reachable only
through those edges receive `status: "skipped"` and are omitted from execution.

**Output:** `{ matched: boolean }` — recorded on the step's `StepExecution.output` for
observability.

**Failure modes:** none intrinsic; a coercion failure on `condition` raises `param_invalid`.

### `@w6w/control` · `foreach`

Runs a sub-block once per item in `items`, collecting outputs.

**Params:**

| Key           | Type     | Required | Description                                                                                                                              |
| ------------- | -------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `items`       | array    | ✅       | Items to iterate.                                                                                                                        |
| `body`        | string[] | ✅       | Step ids forming the sub-block executed per item. Must be a contiguous DAG rooted at the first id, with edges internal to the sub-block. |
| `parallelism` | number   | ⬜       | Max concurrent iterations. Defaults to `1` (sequential). Engines that don't support concurrency clamp to `1` and log at `warn`.          |

**Semantics:** for each item in `items`, the engine spawns a **child scope** where `foreach.item`
and `foreach.index` are added to the run scope for the sub-block's steps. The sub-block's
`StepExecution` records are keyed under `steps.<forEachStepId>.iterations[<index>].<stepId>`. When
all iterations complete, the parent step's `output` is `{ items: [<per-iteration output>] }` where
each per-iteration output is the last step's output in the sub-block.

**Own-output reads are refused.** A step owned by a control's sub-block MUST NOT read that control's
output (`nodes.<id>.output` / `steps.<id>.output`), directly or through any enclosing control: the
output exists only after the sub-block finishes. A host MUST refuse such a workflow at plan time,
naming the step and the control. Inside a `foreach` body the current item is `foreach.item`.

**Failure modes:** if any iteration fails and the parent step's `onError` is `"fail"`, all in-flight
iterations are canceled (via `context.signal`) and the run fails. Under `"continue"`, per-iteration
failures are recorded and iteration continues.

### `@w6w/control` · `parallel`

Runs multiple branches concurrently, joins on all.

**Params:**

| Key        | Type       | Required | Description                                                                                                                                                   |
| ---------- | ---------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `branches` | string[][] | ✅       | Each element is a list of step ids forming one branch. Branches must be disjoint (no shared step ids) and internally connected.                               |
| `strategy` | enum       | ⬜       | `"all"` (default) waits for every branch; `"race"` cancels the losers when one completes; `"any"` waits for the first successful branch and cancels the rest. |

**Semantics:** the engine executes each branch as a sub-DAG. Under `"all"`, waits for every branch
to reach a terminal step status. Under `"race"` / `"any"`, cancels outstanding branches via
`context.signal` after the winner is chosen. Output shape:
`{ branches: [<per-branch last-step-output>] }` (`"all"`),
`{ winner: <index>, output: <last-step-output> }` (`"race"` / `"any"`).

**Portability floor:** every engine MUST support `strategy: "all"`. `"race"` and `"any"` are
strongly encouraged but MAY raise `unsupported_strategy` on engines without cancellation primitives;
workflows depending on them are non-portable to those engines and MUST document this dependency.

### `@w6w/control` · `wait`

Suspends the run for a duration or until a wall-clock time.

**Params:**

| Key        | Type   | Required | Description                                |
| ---------- | ------ | -------- | ------------------------------------------ |
| `duration` | string | ⬜       | ISO-8601 duration (e.g. `"PT5M"` = 5 min). |
| `until`    | string | ⬜       | ISO-8601 timestamp.                        |

Exactly one of `duration` / `until` MUST be provided.

**Semantics:** the engine calls `context.schedule({ afterMs, resumeToken })` (or
`{ at, resumeToken }` for `until`), then returns a `RunResult` with `status: "queued"` and a
`suspendedAt` marker. The host later invokes `engine.resume({ runId, resumeToken, context })` when
the schedule fires. **`wait` requires the host to implement `context.schedule`**; engines running
under a host without it MUST fail at plan time with `unsupported_wait`.

### `@w6w/control` · `aggregate`

> **Additive (2026-07-23).** A fan-in join that pairs with node input cardinality
> (`Step.ports.in > 1`, see [Node Types RFC](./node-types.md#ports--cardinality)). It extends the
> canonical set with a **join** semantic; it introduces no new host primitive — the "wait for all"
> is the engine's existing topological ordering, not a new suspension point.

Waits for **all** inbound edges to arrive, then combines their source outputs into one value.

**Params:**

| Key    | Type | Required | Description                                                                                       |
| ------ | ---- | -------- | ------------------------------------------------------------------------------------------------- |
| `mode` | enum | ✅       | `"array"` (ordered collection of inbound outputs) or `"object"` (shallow-merge, later edges win). |

**Semantics:** an `aggregate` node sits on a node that declares `ports.in > 1`, so several upstream
branches point at it. The engine's planning already topologically orders the graph: a node does not
run until **every** node with an edge into it has reached a terminal status. `aggregate` relies on
that existing **join** — it needs no `context.schedule` / suspension. When the engine reaches the
node, all of its inbound edges' source steps have already run, so their outputs are present in the
run scope at `steps.<sourceId>.output`. The engine reads those source outputs, in the workflow's
declared inbound-edge order, and produces:

- `mode: "array"` → `{ result: [<source output>, …] }` — an ordered array, one entry per inbound
  edge.
- `mode: "object"` → `{ result: { …shallow-merged } }` — the inbound source outputs shallow-merged
  into one object; on key collision the **later** edge (in declared order) wins.

Inbound edges whose source was **skipped** (e.g. the unmatched branch of an `if`) contribute no
entry.

**Output:** `{ result: unknown[] | Record<string, unknown> }` — recorded on the step's
`StepExecution.output` and referenceable downstream as `steps.<aggregateStepId>.output.result`.

**Failure modes:** none intrinsic. `first` / `last` / custom-expression modes are out of scope for
v1; an unknown `mode` raises `param_invalid`.

## Conformance

A host + engine pair conform to this RFC when the following invariants hold:

1. **Planning determinism.** Two runs of the same `Workflow` produce the same step order (up to ties
   broken by declared order).
2. **Checkpoint durability.** After a process crash, `state.load(runId)` returns a state that
   reflects the last successful `state.checkpoint()`.
3. **Retry classification.** `phase: "auth"` errors are never retried. `phase: "execute"` errors are
   retried only when the action declares `idempotent: true` OR the error object sets
   `retryable: true`.
4. **Replay determinism.** Replaying a run reuses recorded `StepExecution.output` verbatim for
   previously-succeeded steps and produces the same terminal `status`. See
   [Workflow RFC — Amendment — 2026-10-12: step execution metadata (`steps.<id>.meta`)](./workflow.md#amendment--2026-10-12-step-execution-metadata-stepsidmeta):
   stored `StepExecution.meta` is reused wherever stored `output` is.
5. **Control set support.** All four canonical controls interpret as specified. Unknown control
   actions raise `unknown_control` at plan time (never at run time).
6. **Expression scope.** The engine populates `vars`, `steps`, and `trigger` in every expression
   evaluation as specified in the [Workflow RFC](./workflow.md#expression-markers). Within a
   `foreach` sub-block, `foreach.item` and `foreach.index` are added. See
   [Workflow RFC — Amendment — 2026-08-11: the multipart expression envelope and the `render` part kind](./workflow.md#amendment--2026-08-11-the-multipart-expression-envelope-exprvalue-and-the-render-part-kind-f-3),
   which adds the `secrets` and `documents` roots to that enumeration and governs it. See
   [Workflow RFC — Amendment — 2026-10-12: step execution metadata (`steps.<id>.meta`)](./workflow.md#amendment--2026-10-12-step-execution-metadata-stepsidmeta),
   which adds `meta` beside `output` in each `steps` entry of the scope; the engine still populates
   no new root.
7. **Cancellation.** When `context.signal` fires, the engine finishes the in-flight step invocation
   (best-effort abort via the runtime), then transitions the run to `status: "canceled"` and stops.
8. **Suspend / resume.** After `wait`, the engine may only be resumed via
   `resume(runId, resumeToken)` where the token matches the one passed to `context.schedule`.
9. **Error routing** (fixture tag `error-routing`). A step that ends `failed` and declares at least
   one outgoing edge with `when: "error"` routes down that edge — its `onError` is not consulted —
   and the step's outgoing `when: "success"` edges are marked skipped; on `succeeded`, the converse.
   Any `StepError` `phase` routes, and routing happens only after `retry` is exhausted or the error
   is non-retryable. A step that is the target of both a success edge and an error edge out of the
   same step executes **exactly once** (skipped edges are keyed by `(from, to, when)`, and a step is
   skipped only when every one of its incoming edges is skipped). A run whose error branch completes
   ends `status: "succeeded"` with the failed step's `StepExecution` retained (`status: "failed"`,
   `error` populated).

A conformance test fixtures package (`@w6w/engine-conformance`, TBD) will ship alongside this RFC.
Each invariant maps to one or more fixtures the engine's harness runs against. A `run-conformance`
CLI in the reference engine repo demonstrates the shape.

## Reference implementation

`w6w-io/w6w-workflow` ships the reference engine, MIT-licensed. It is one implementation of the
contract in this RFC — not the sole owner of it. The reference engine's package is
`@w6w/workflow-engine`; it exports the `Engine` interface and a `createEngine()` factory. Hosts that
only need one engine can construct it directly; hosts that want to swap can inject an alternate
implementation.

The reference engine's execution model is documented in the workflow repo's `README.md` and is not
part of this RFC — it is descriptive of one conforming choice, not prescriptive of the contract.

## Open questions

1. **Nested control actions.** Can `foreach.body` contain `parallel`, or a nested `foreach`? First
   read: yes, uniformly — the sub-block is just a sub-DAG that follows the same rules. But it
   multiplies the state-management surface; worth stating explicitly.
2. **Cursor state in `foreach`.** When a run resumes mid-`foreach`, which iterations are considered
   complete? Options: (a) all iterations that reached a terminal step, (b) checkpoint iterations
   individually so partial iteration state resumes. (a) is simpler; (b) is more efficient for long
   iterations.
3. **Error propagation across `parallel` branches.** When one branch fails under `strategy: "all"`,
   do in-flight branches continue to completion or receive `context.signal`? This RFC picks
   cancellation; some engines may prefer completion to preserve side-effects — worth pinning
   explicitly.
4. **`schedule` with monotonic vs. wall-clock time.** `wait { until }` uses wall-clock; if the
   system clock jumps, does the resume fire early or on the intended timestamp? Host concern, but
   the contract should say the engine assumes wall-clock semantics.
5. **Extension control actions.** How does a partner-supplied control action become interpretable?
   Options: (a) engine plugins registered at construction, (b) each control action ships a
   `semantics` module the engine loads in a sandbox, (c) purely convention — the workflow declares
   which engine it targets. Deferred to a future `extensions.md` RFC.
6. **Engine identity in `WorkflowContext.run`.** Should the run's context expose which engine ran it
   (`engineId`, `engineVersion`) so replays can reject cross-engine deltas? Useful for debugging;
   adds a small field.

## Status ladder

- `Draft` — under active design; fields and shape may change without notice.
- `Review` — proposal is feature-complete; soliciting feedback before freeze.
- `Final` — frozen for `manifestVersion: "2"` (matches the Workflow RFC). Breaking changes require a
  new RFC and a `manifestVersion` bump.
- `Superseded` — replaced by another RFC; carry a pointer to its successor.

## Amendment — 2026-10-07: the scheduler and `@w6w/control` · `merge`

> **Additive.** Nothing above is edited. This amendment **supersedes** the following base text:
>
> - the canonical-controls list ("the four control actions listed here", the `if`, `foreach`,
>   `parallel`, `wait` enumeration in Summary, Goals and Conformance 5) — the canonical set also
>   contains **`aggregate`** (added by the 2026-07-23 additive section but never listed) and
>   **`merge`**;
> - base line 35, "Extending the control set beyond the canonical four" — the canonical set is no
>   longer four; and base line 287 (Conformance 5), "All four canonical controls interpret as
>   specified" — read "all canonical controls", including `aggregate` and `merge`;
> - the `aggregate` section's description as a standalone control — it is now `merge` without
>   entries (see below). It stays valid forever, hidden from palettes.
>
> Open question 1 of the [Workflow RFC](./workflow.md#open-questions) stays open.

### Scheduler

Planning is unchanged. Execution depends on
[`Step.fanOut`](./workflow.md#amendment--2026-10-07-stepfanout-and-parallel-scheduling):

- A plan with **no** `fanOut: "parallel"` step MUST run the plain `plan.order` loop, observably
  identical to before this amendment.
- Otherwise the engine runs the **strand scheduler**: a strand runs one step at a time, always the
  earliest-in-plan-order ready step assigned to it; a step is ready when every inbound edge is
  resolved (source terminal or edge skipped). When a `parallel` step completes, its newly-ready
  direct successors in plan order S1…Sk are placed: S1 continues the strand, S2…Sk open new strands.
  A join runs once, on the strand of its earliest-plan-order inbound source. No concurrency cap.
- Checkpoint calls are serialized (one in flight, completion order); `RunStatePatch` is unchanged.
- On `fail` / `wait` suspension / abort the engine stops launching, drains in-flight steps, then
  finalizes. Reported error = first failure by plan order; suspend token = first suspended step by
  plan order; `lastOutput` = last succeeded step by plan order. Replay `from` = the step and all its
  graph descendants.
- The engine never reads `ports` (enforcement is editor + import only).

### `@w6w/control` · `merge`

The fan-in join with optional explicit entries. No new reserved `@w6w/*` id; no new host primitive.

**Params:**

| Key       | Type                                 | Required | Description                                                    |
| --------- | ------------------------------------ | -------- | -------------------------------------------------------------- |
| `mode`    | enum                                 | ✅       | `"array"` or `"object"`.                                       |
| `entries` | `{ key?: string; value: unknown }[]` | ⬜       | Explicit entries. Absent or empty ⇒ the `aggregate` behaviour. |

**Output:** `{ result }`, referenceable as `steps.<id>.output.result`.

- **No / empty `entries`** — exactly `aggregate`: `array` ⇒ inbound source outputs in incoming-edge
  order, `undefined` dropped; `object` ⇒ inbound outputs shallow-merged, later edge wins.
- **With `entries`** — `array` ⇒ the entry values in order, `undefined` dropped; `object` ⇒
  `{ [key]: value }` in order, `undefined` values omitted. In `object` mode an empty or duplicate
  `key` raises `param_invalid`.
- **Single-reference rule (type-preserving).** An entry `value` that is exactly ONE reference — an
  `ExprValue`, or a template string whose only part is a single run-scope `var` marker with no
  surrounding text — resolves to the referenced value **type-preserved** (as `{ "$": ref }` does:
  numbers, objects, arrays, booleans stay themselves). Any other value resolves like every `with`
  value (templates yield strings).
- **Equivalence.** `aggregate` ≡ `merge` without entries. Engines SHOULD share one join function.

## Amendment — 2026-10-22: run-record terms are `nodes` / `NodeExecution{nodeId}`

> **Additive.** Companion to
> [Workflow RFC — Amendment — 2026-10-22: workflow vertices are `nodes`](./workflow.md#amendment--2026-10-22-workflow-vertices-are-nodes).
> This section is the **one place** the run-record terms are stated; every earlier `StepExecution`,
> `stepId`, `RunState.steps` and "step" in this file is read under it. No earlier sentence is
> edited.

- **`NodeExecution` is canonical**, keyed by `nodeId`. It is the per-vertex record formerly called
  `StepExecution` (`stepId`); the fields are otherwise unchanged. `@w6w/workflow-types` keeps
  `StepExecution`/`StepStatus` as deprecated aliases of `NodeExecution`/`NodeStatus`.
- **`RunState.nodes` is canonical.** It is the collection formerly named `RunState.steps`. Foreach
  iteration records are keyed `nodes.<forEachNodeId>.iterations[<index>].<nodeId>`.
- **The wire also emits the aliases on read.** A run read (HTTP run read, MCP run-status) carries
  `nodes` and also the `steps` alias holding the same records, and `nodeId` with `stepId` alongside
  it. Writers and engines emit `nodes`/`nodeId`; a reader accepts either.
- **Persisted columns are not renamed.** Storage names such as `node_executions.step_id` stay as
  they are and are mapped in the repository layer. HTTP paths (`/workflows/:id/steps/:stepId/tests`)
  and hub-spoke wire field names are unchanged.
- **`NodeRun` remains the executeNode record** — the result of
  `executeNode(workflow, nodeId, startState)`, defined in
  [Node Types RFC — NodeRun](./node-types.md#noderun). It is a different record from
  `NodeExecution`, which is the run-state record.
- **Engine host-hook requests** (`InvokeStepRequest` and kin) keep `stepId`: it feeds
  `Invocation.context.stepId`, which this amendment does not change.
- `StepError`, `StepMeta`, `StepUses` and `RunState.stepErrors` keep their names.

## Amendment — 2026-10-30: per-iteration records for `foreach`

> Settles what a `foreach` run records per iteration. It qualifies, without editing them: the `body`
> row ("contiguous DAG" — the editor authors `body` as a linear list, see (e)); the Semantics keying
> `steps.<forEachStepId>.iterations[<index>].<stepId>`; the Failure-modes `"continue"` sentence (see
> (c)); Open questions 1 (**Nested control actions**, see (d)) and 2 (**Cursor state** in `foreach`,
> see (f)); the 2026-10-07 bullet "`RunStatePatch` is unchanged" and the same sentence in the
> Scheduler section of `workflow.md` (see (g)); and the 2026-10-22 bullet keying
> `nodes.<forEachNodeId>.iterations[<index>].<nodeId>` (see (b)).

**(a) Checkpoint seam.** `RunStatePatch` gains an optional `iteration`, and `RunState` an optional
`iterations` side table:

```ts
RunStatePatch.iteration?: { nodeId: string /* the For each */; index: number; node: NodeExecution }
RunState.iterations?: Record<string, Record<number, Record<string, NodeExecution>>>
```

Every body-step execution in every iteration is checkpointed through `patch.iteration`, on success
and on failure. Body step ids are never keys in `RunState.nodes`. The For each's own record is
checkpointed `running` before iteration 0, and its `output` stays `{ items: [...] }`.

**(b) Keying.** The keying written above as `steps.<forEachStepId>.iterations[<index>].<stepId>` and
`nodes.<forEachNodeId>.iterations[<index>].<nodeId>` is realised in engine state as
`RunState.iterations[<forEachNodeId>][<index>][<nodeId>]`. On the reference host's run read
(`GET /runs/:id`), only a For each node record gains `iterations[]`, sorted by index, each
`{ index, status, failedNodeId?, nodes }` with `status` one of `succeeded`, `failed`, `running` and
`nodes` keyed by body step id, plus `iterationsTotal`, `iterationsFailed` and `iterationsTruncated`.
A host may cap the served list; the reference serves the first 100 by index plus every failed
iteration. `?wait=true` does not carry iterations.

**(c) `continue` is not implemented per iteration.** Per-iteration `onError: "continue"` is not
implemented: the first failed iteration aborts the loop, and later items are not invoked. The
Failure-modes sentence describing per-iteration continuation is not realised by the reference.

**(d) Scope.** A `foreach` records iterations, whether it runs from the main graph or inside another
`foreach`'s body. `if` and `parallel` sub-blocks record none themselves. A body step of a nested
`foreach` is recorded under the INNER `foreach`'s id and index, and its `RunStatePatch.iteration`
gains `outer?: number[]`, the enclosing loops' indexes, outermost first (absent for a top-level
loop, so its patches are unchanged). `RunState.iterations` has no slot for `outer`: how a host
stores nested records is host-encoded. Nested `foreach` is supported (Open question 1 is settled for
`foreach`-in-`foreach`).

**(e) Body shape.** The editor authors `body` as a linear list and the engine runs it as an ordered
list. The editor manifest declares `body` `required: false` (canvas-owned, `hidden`, see the
`param.md` 2026-10-30 amendment), while the engine still requires it at run time.

**(f) Not resume state.** Iteration records are a record of what ran, not resume state; which
iterations count as complete on resume (Open question 2) stays open.

**(g) Additive and mixed versions.** `iteration` is additive. A consumer that predates it drops it:
the hub's `runStatePatch` inspects only `status` and deliberately does not inspect any other key. A
mixed-version pair therefore loses per-iteration records, not the run. The earlier sentences
"`RunStatePatch` is unchanged" (here and in `workflow.md`) read as of their own dates.

## Amendment — 2026-10-30: trigger-entry run start (B-1)

Additive. `RunSeed` gains `entry?: string` (a node id) and `RunState`/`RunStatePatch` gain
`entry?: string`.

- **`entry` absent** — unchanged: every root starts.
- **`entry` set** — only the entry node and the nodes reachable from it via edges execute. Every
  other root — trigger-class or not (a floating non-trigger node included) — is **not executed**: it
  is recorded `skipped`, and so is every node reachable only from skipped roots (its outgoing edges
  are marked skipped and the ordinary edge-skip rule propagates). A join reachable from the entry
  still runs under the existing join semantics. A non-root node follows ordinary edge-skip.
- **Invalid `entry`** — an `entry` naming a node that is not in the workflow, or a node that is not
  a trigger node, is a `PlanError` raised before any node runs and before any checkpoint.
- **Both schedulers** (sequential and ready-set) obey the rule identically.
- **Persistence.** `entry` is written with the run's first checkpoint and read back by resume and
  replay (as `event` is), so a resumed run keeps the other triggers skipped.

### Conformance (additive)

An engine MUST, for T1→A→J, T2→B→J plus a floating non-trigger root F: with `entry: "T1"` run T1, A
and J and skip T2, B and F; with `entry: "T2"` the mirror image; with no `entry` run all six. The
reference fixtures are the three `trigger-entry` entries in `@w6w/engine-conformance`.

## Amendment — 2026-10-31: partial runs from one node (`startFrom`) and disabled nodes

Additive. `RunSeed` gains
`startFrom?: { node: string; stopAt?: string[]; nodes?: Record<string, {
output?, meta? }> }`, and
`RunState`/`RunStatePatch` gain the same `startFrom`. It is what an editor's ▶ "run from this node"
sends: a real run with the normal executor, not a second one.

- **Reach.** `node` and every main-graph node reachable from it along edges execute, routing as in a
  full run (If true/false routes, Router routes, error edges, For each bodies, joins). A `node`
  owned by a control's sub-block starts at its outermost owning control, since its block needs the
  loop item. The start node runs even when no inbound edge is live.
- **Outside the reach.** A node with an entry in `nodes` is recorded `succeeded` with that output
  (its success edges stay live, its error edges are skipped), so downstream expressions resolve as
  after a real run. Every other node is recorded `skipped` with all outgoing edges skipped.
- **Stop points.** A node in `stopAt` (other than the start node) is recorded `skipped` and its
  outgoing edges are skipped, so each path stops before it; inside a sub-block it skips the rest of
  that block. `stopAt` comes from the editor's paused nodes (`Node.ui.paused`, see the Node Types
  RFC); published and triggered runs never carry one.
- **Invalid `node`.** A `node` not in the workflow is a `PlanError` before anything runs.
- **Persistence.** `startFrom` is written with the first checkpoint and read back on resume and
  replay, like `entry`.

**Disabled nodes** (`Node.disabled: true`, Node Types RFC) are recorded `skipped` in every run, with
every outgoing edge skipped, so a node reached only through one skips too and a join with another
live inbound edge still runs. Inside a sub-block a disabled step skips the rest of its block. Both
schedulers obey both rules identically.

### Conformance (additive)

For T1→A→B→C→D plus T2→E and A→J, E→J: `startFrom: { node: "A", stopAt: ["C"], nodes: { T1 } }`
executes A, B and J, records T1 `succeeded` with the supplied output and skips C, D, T2 and E. With
`B.disabled` and no `startFrom`, B, C and D are skipped and J still runs. Reference tests:
`w6w-workflow` `tests/start_from_test.ts`.

## Amendment — 2026-10-31: a `foreach` body may branch

> Realises the `body` row's "contiguous DAG rooted at the first id, with edges internal to the
> sub-block", and qualifies the 2026-10-30 amendment's (e) **Body shape** ("the engine runs it as an
> ordered list") and the **Scope** sentence of failure-conditioned edges above ("a main-graph edge
> touching one is already rejected"), with its twin in `workflow.md`.

- **Body edges.** An edge whose `from` and `to` are both in the same `foreach`'s `body` is a body
  edge. It is not a main-graph edge: it never enters the main topological order, and the 2026-10-07
  scheduler never sees it. Every other edge touching a sub-block step is still a `PlanError` — no
  edge enters a body from outside, leaves one, or links the `foreach` to its own body; `if`
  `then`/`else` and `parallel` `branches` blocks still take no edges.
- **Shape.** A body with body edges MUST be a DAG rooted at `body[0]`: `body[0]` has no inbound body
  edge and every other body step has at least one. Violations are `PlanError`s at load time.
- **Execution.** A body with no body edges runs as the ordered list it was. A body with any runs per
  item as a graph, in topological order (ties by `body` order), under the same per-iteration scope:
  an edge-mode `if` takes its branch (`route: "false"` for false, unrouted or `"true"` for true), a
  `@w6w/router` takes its matched route, a failed step with a `when: "error"` body edge routes down
  it (otherwise the iteration fails, as before), and a step whose inbound body edges are all skipped
  is `skipped`. Branches may end separately; joins are allowed. The iteration's output is the output
  of the last step that succeeded, in that order. Skips never carry into the next item.
- **Unchanged.** A Stop workflow in any branch ends the loop and the run; a disabled step or a
  `startFrom.stopAt` point is `skipped` and skips what depends on it; per-iteration records (the
  2026-10-30 amendment) cover every body step, skipped ones included.
- **Router placement.** A `@w6w/router` may sit in a `foreach` body that has body edges, or last in
  one that has none; anywhere else in a sub-block it is a `PlanError` (it needs edges to route).

### Conformance (additive)

`foreach` over `[1, 2, 3]` with body `[gate, even, odd, join]` and body edges `gate→even`,
`gate→odd (route "false")`, `even→join`, `odd→join`, where `gate` is `if item is even`: items 1 and
3 run `odd` then `join`, item 2 runs `even` then `join`, and each iteration records the untaken step
`skipped`. Reference tests: `w6w-workflow` `tests/foreach_branching_body_test.ts`.

## Amendment — 2026-11-01: a `foreach`'s ports as edge routes

> Qualifies the 2026-10-31 amendment's **Body edges** sentence ("no edge … links the `foreach` to
> its own body"). An editor draws a `foreach` with two exits, **Each item** and **Done**; an edge
> that leaves one without naming it cannot be told apart from the other by any reader.

- **`route: "each"`.** An edge from a `foreach` to `body[0]` with `route: "each"` names the Each
  item port. It restates `with.body[0]` and is not a main-graph edge: it never enters the
  topological order. An `"each"` edge to any other step, or with `when: "error"`, is a `PlanError`.
  `with.body` stays the authority on what the body is; the edge is optional.
- **`route: "done"`.** A main-graph success edge from a `foreach` with `route: "done"` names the
  Done port: its target runs once, after every iteration has finished. An unrouted success edge from
  a `foreach`, the shape saved before this amendment, is read as Done too. Any other `route` on an
  edge leaving a `foreach` is a `PlanError`.
- **Unchanged.** A Stop workflow in the body ends the loop and the run: no later item runs and
  nothing on Done runs, and the run's output is `{ stopped: true }`. In a body with no body edges, a
  false `if` skips the rest of the body for that item.

### Conformance (additive)

A `foreach` over `[1, 2, 3]` with body `[gate, count, stop]` (`gate` is `if item = 2`, `stop` an
unconditional Stop workflow) and a `"done"` edge to `after`: item 1 skips `count` and `stop`, item 2
runs `count` and then stops the run, item 3 never runs, and `after` is `skipped`. Over `[1, 3, 5]`,
`after` runs exactly once, after the third item, whether its edge is `"done"` or unrouted. Reference
tests: `w6w-workflow` `tests/foreach_ports_test.ts`.

## Amendment — 2026-11-01: applying writes to the run state tree

> **Additive.** Specifies when and in what order the engine applies `Node.state` writes to the run
> state tree defined in the
> [Workflow RFC amendment of this date](./workflow.md#amendment--2026-11-01-the-run-state-tree-workflowinitialstate-nodestate),
> what a node reads, and what is persisted. It supersedes Conformance item 6's root list ("`vars`,
> `steps`, and `trigger`") by reference: item 6 is read as also populating `state`, see
> [Conformance](#conformance). No earlier sentence is edited.

- **Order is the plan's, never the clock's.** A node's writes are applied in the order of its rank,
  its index in `plan.order`; within a node, in op order (the mode's row order). The same writes land
  in the same order whatever the completion timing of concurrent branches. Ties in rank do not
  exist: the order is total.
- **A node's read view.** What `{{ state.x }}` (and `var`, `vars`) returns inside a node is the seed
  tree with the writes of that node's **succeeded ancestors** folded in, in rank order. A write by a
  node that is not an ancestor (a concurrent sibling, a later node) is invisible to it.
- **Race.** A `@w6w/race` node's read view is the winning (first-arriving) input's ancestors'
  writes, and the nodes after it read the same view plus the Race's own record. Paths that lost the
  race contribute nothing to what the tail reads, even though their own writes still land in the
  final tree.
- **`foreach`.** A body step's ops are hoisted onto the `foreach` node's record, ordered by item
  index and then by body order (the body's topological order when it has body edges), and are
  recorded **only when the `foreach` succeeds**. Within an iteration a body step reads the tree plus
  the writes of earlier items and earlier steps of its own item. A retried body step writes once.
- **Parallel control.** For a `@w6w/control` `parallel`, branch ops apply in branch declaration
  order, then step order within a branch, whatever order the branches finish in.
- **Concurrency is a plan-time warning.** Two writers are concurrent iff neither is an ancestor of
  the other and they sit on different outgoing edges below one `fanOut: "parallel"` node, or in
  different `branches` of one `parallel` (or race) control. The engine reports a
  `state_parallel_write` warning naming both nodes and the shorter of the two overlapping paths, and
  `state_reserved_key` for a static write to `nodes`, `trigger` or `foreach` at the top level.
  Distinct entry triggers, and converging trigger paths, never warn, and a plan with no parallel
  fan-out is sequential. The warnings do not fail the plan.
  `packages/expr/tests/fixtures/state-write-conflicts.json` is the shared table.
- **Who writes.** A failed node, a skipped node and a node whose output is `undefined` write
  nothing; a node that fails and takes an error edge writes nothing. A retried node writes once,
  from its successful attempt. In a
  [partial run](#amendment--2026-10-31-partial-runs-from-one-node-startfrom-and-disabled-nodes), the
  stand-in outputs for the nodes upstream of `startFrom` (recorded or pinned sample outputs) write
  to the tree exactly as real outputs do, in rank order, so the run starts from the state the full
  run would have reached.
- **Persistence.** Each `NodeExecution.stateWrites` holds the node's computed ops after the secret
  strip and the caps, warn ops (a skipped write and its warning code) included.
  `RunStatePatch.state` carries the folded tree and `RunStatePatch.stateLog` the write log (one row
  per change or warning, from a base row `seq: 0` that holds the seed, capped by `logRows` and
  `logChars`) on every checkpoint whose node added ops and at a terminal or suspended status. The
  seed keys that came from project variables and that no write touched are **not** persisted, which
  keeps the persisted tree to what the run itself chose. `RunState.state` is persisted only when the
  workflow has `initialState` or at least one node whose effective state config is not `off`;
  otherwise no `state` is persisted or returned.
- **Resume.** A resumed run rebuilds the tree, and every read view, from the persisted `stateWrites`
  of its succeeded nodes, in rank order. It ignores the persisted `state` snapshot (that is for
  readers), so a node that is re-run after a crash never writes twice.

### Conformance (additive)

**Determinism.** For a workflow and a set of node outputs, the final tree and the write log are the
same whatever order concurrent branches finish in. Testably: a parallel fan-out whose two children
write the same key leaves the key the later child's value in `plan.order`, in 100 runs with random
branch latencies.

**Replay equivalence.** The tree a resumed run rebuilds from `stateWrites` equals the tree the live
run had folded at that point. Testably: interrupt a run after each node in turn, resume it, and
compare the final tree and log with an uninterrupted run; no `append` is applied twice.

An engine that populates `state` beside `vars`, `steps` and `trigger` as Conformance item 6 and the
[Workflow RFC amendment](./workflow.md#amendment--2026-11-01-the-run-state-tree-workflowinitialstate-nodestate)
describe conforms; the root list of item 6 is read as ending with `state`.

## Amendment — 2026-11-25: an entry trigger with inbound edges

Additive, refining the 2026-10-30 trigger-entry rule. A trigger node may have inbound edges — the
`@w6w/form` trigger takes them from its **pre-form steps**, the steps the host runs when the form's
page opens so their outputs can fill the form (choices, autocomplete, defaults).

- **The entry is never skipped through its inbound edges.** With `entry` set, the entry node
  executes even when every inbound edge is skipped (its sources are roots the fire did not run, so
  their edges say nothing about whether the trigger fired). Every other node — a non-entry trigger
  included — follows ordinary edge-skip, unchanged.
- **Pre-form outputs.** A host that wants the pre-form steps' outputs readable downstream of the
  entry supplies them as `startFrom: { node: <entry>, nodes: { <pre-form id>: { output } } }` — the
  2026-10-31 partial-run mechanism, unchanged: they are recorded `succeeded` with those outputs and
  never executed by the run.

### Conformance (additive)

For P→F→Z with F a trigger node and `entry: "F"`, an engine MUST run F and Z and record P skipped,
under both schedulers.

## Amendment — 2026-11-25: conditional loops — `@w6w/control` · `while` and `paginate`

> **Additive.** Adds two loops to the canonical control set, each a **tandem** of an opener and a
> closer: `while` / `while-end` ("Repeat") and `paginate` / `paginate-end` ("Paginate"). No earlier
> sentence is edited. Read under this amendment:
>
> - the canonical-controls list (Summary, Goals, the section heading's "four", Conformance 5, and
>   the 2026-10-07 amendment's reading of them) — the set also contains these four actions;
> - Conformance 6's root list — within a While or Paginate body, `loop` is added (below);
> - Open question 1 — nesting is settled for these loops: they nest in each other and in `foreach`,
>   and `foreach` nests in them;
> - the [2026-10-30](#amendment--2026-10-30-per-iteration-records-for-foreach),
>   [2026-10-31](#amendment--2026-10-31-a-foreach-body-may-branch) and
>   [2026-11-01 ports](#amendment--2026-11-01-a-foreachs-ports-as-edge-routes) amendments — their
>   per-iteration records, body edges and `"each"` / `"done"` routes apply to a `while` or
>   `paginate` opener exactly as to a `foreach`, a pass standing for an item.
>
> Companions:
> [Workflow RFC — the `loop` run-scope root](./workflow.md#amendment--2026-11-25-the-loop-run-scope-root)
> and
> [Node Types RFC — conditional loops](./node-types.md#amendment--2026-11-25-conditional-loops-in-w6wcontrol).

`foreach` iterates a list known before its first item. A loop whose number of passes is known only
after each pass (poll a job until it is done; walk a vendor's pages while it says there are more)
cannot be a back-edge, because the graph stays a DAG. It is a tandem instead: the opener runs a
body, the body ends with the closer, and the engine feeds the closer's decision into the next pass.

### The tandem

| Loop     | Opener     | Closer         | The closer decides with                                   |
| -------- | ---------- | -------------- | --------------------------------------------------------- |
| While    | `while`    | `while-end`    | `continue` (boolean)                                      |
| Paginate | `paginate` | `paginate-end` | `hasMore` (boolean), plus `continuation`, `meta`, `items` |

1. An opener's `with.body` lists its body step ids exactly as `foreach`'s does, and the body may
   branch through body edges.
2. **The closer is the body's last id and its unique sink:** every other body step reaches it, and
   it has no outgoing body edge. An opener has exactly one closer, of its own kind (`while-end` in a
   `while`, `paginate-end` in a `paginate`). Each violation is a `PlanError` at load time: a closer
   that is not directly in the body of an opener of its kind is `loop_closer_orphan`; an opener
   without one is `loop_closer_missing`; a second closer, a closer that is not last, a closer with
   an outgoing body edge, or a body step that does not reach the closer is `loop_closer_not_sink`.
3. A body may be the closer alone (`body: ["end"]`).
4. **Do-while.** The body always runs at least once; the closer is evaluated at the end of each
   pass.

### Params and decisions

The host computes each decision through the one invoke seam, as for every control. Every refusal is
`param_invalid` and never echoes an input value.

| Action         | Params (default)                                                                                       | Decision                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `while`        | `maxIterations` (`200`, an integer 1–10,000), `onMax` (`"fail"` or `"stop"`, default `"fail"`), `body` | `{ maxIterations, onMax }`                                                                           |
| `paginate`     | as `while`, plus `start` (`1`, finite) and `increment` (`1`, finite and not `0`)                       | `{ maxIterations, onMax, start, increment }`                                                         |
| `while-end`    | `continue` (`false`)                                                                                   | `{ continue }`, a strict boolean: a non-boolean is refused, never coerced                            |
| `paginate-end` | `hasMore` (required), `continuation`, `meta`, `items`                                                  | `{ hasMore: boolean, continuation: string \| null, meta: object \| null, items: unknown[] \| null }` |

An empty or absent `continuation` is `null`. A closer's decision is its output. Because the closer's
`continuation`, `meta` and `items` are stored with the loop's records and handed to the next pass, a
closer whose `with` reads a vault secret at one of those keys is refused (`param_invalid`), as a
`merge` entry is; `continue` and `hasMore` may compare against a secret.

### Scope — the `loop` root

Inside a While or Paginate body every step, the closer included, reads `loop`:

| Path                | While | Paginate | Value                                                                  |
| ------------------- | ----- | -------- | ---------------------------------------------------------------------- |
| `loop.index`        | ✓     | ✓        | the 0-based pass number                                                |
| `loop.iteration`    | ✓     | ✓        | the 1-based pass number                                                |
| `loop.page`         |       | ✓        | `start + index × increment`: the page number, or the offset            |
| `loop.continuation` |       | ✓        | the previous closer's `continuation`; `null` on the first pass         |
| `loop.meta`         |       | ✓        | the previous closer's `meta`; `null` on the first pass                 |
| `loop.previous`     | ✓     | ✓        | the previous closer's whole decision; `null` on the first pass         |
| `loop.loops.<id>`   | ✓     | ✓        | every enclosing While or Paginate by opener id, the innermost included |

`loop` names the INNERMOST While or Paginate, as `foreach` names the innermost For each. The two
roots are independent: a For each inside a Paginate reads both. Outside a While or Paginate body
`loop` is absent. `loop` is a reserved top-level state key, like `foreach` (a static write to it
warns `state_reserved_key`).

### Execution

Sequential, like `foreach`. With `max = maxIterations`:

```
for i = 0 … :
  if i == max: onMax == "fail" → fail `loop_max_reached`; onMax == "stop" → end (reachedMax = true)
  if canceled → stop (checked between passes)
  run the body with loop = { index: i, iteration: i + 1, page?, continuation?, meta?, previous, loops }
  decision = this pass's closer output
  paginate: append decision.items when it is an array
  if decision.continue (while) / decision.hasMore (paginate) is not true: end
```

- Each pass is a sub-block run, its body-step records checkpointed under
  `RunState.iterations[<openerId>][<pass>]`, as a `foreach` item's are.
- A failed body step fails the loop (with no `when: "error"` body edge to route it), as in
  `foreach`. A Stop workflow in the body ends the loop and the run; the opener's output is
  `{ stopped: true }`.
- **A false If ends the loop.** A pass in which the closer did not run, because a false `if` (or any
  skip) left it unreached, ends the loop as if the closer had returned `false`.
- Collected `items` are capped at 100,000; one more fails the opener with `too_large`.
- `loop_max_reached` and `too_large` are phase `execute` and not retryable.

### Output

Read downstream through the opener's Done port (`steps.<openerId>.output`):

- `while` → `{ iterations, reachedMax, last }`: `iterations` is the number of passes run, and `last`
  the final closer decision (`null` when the closer never ran).
- `paginate` → `{ pages, reachedMax, items, continuation, meta }`: `items` is every page's `items`
  concatenated in page order; `continuation` and `meta` are the last page's (`null` when absent).

`reachedMax` is `true` only when `onMax: "stop"` ended the loop.

### Known gaps

- **Resume restarts the loop.** A run resumed after a crash mid-loop runs the loop again from pass
  0, as a `foreach` restarts from its first item (Open question 2 stays open for all three loops).
  Body steps with side effects run again on those passes.
- **No parallel passes.** A pass depends on the previous one; there is no `parallelism`.
- **A false If is not a "continue".** There is no way to skip the rest of one pass and still run
  another: a skipped closer ends the loop.

### Conformance (additive)

An engine MUST, with `while` body `[poll, end]` where `end.continue` is `{{ loop.iteration < 3 }}`,
run `poll` three times and output `{ iterations: 3, reachedMax: false }` with `last` the third
decision; with `maxIterations: 2` fail `loop_max_reached` under `onMax: "fail"`, and output
`reachedMax: true` after two passes under `"stop"`. With `paginate` `start: 0, increment: 50` and a
closer whose `items` is two records and whose `hasMore` is `{{ loop.page < 100 }}`, it MUST read
`loop.page` as 0, 50 and 100 and output `pages: 3` with the six records in order. A `while-end`
outside a `while` body MUST fail planning with `loop_closer_orphan`. Reference tests: `w6w-workflow`
`tests/loop_*_test.ts`.

## Amendment — 2026-12-01: `@w6w/list` · `enrich` — a For each with an enriched output

`@w6w/list` · `enrich` ("Enrich each item") is a `foreach` whose output is the input list enriched,
not the per-iteration results. Everything else is a `foreach`'s: it classifies as a control node;
`with.body` lists the step ids it owns; its edges are routed `each` (to `body[0]`) and `done`; a
body step reads `foreach.item` / `foreach.index` / `foreach.loops`; a body step reading the opener's
own output fails planning. The host answers its decision with `{ items, saveAs }`, refusing `items`
that is not an array (`param_invalid`).

### `saveAs` and the output

`saveAs` is one field name: trimmed, no `.`, and not `__proto__`, `prototype` or `constructor`
(`param_invalid`). With `r` the output of the body's last step for item `x` (as for `foreach`):

- `saveAs` empty or unset → the item becomes `r`, or stays `x` when `r` is `undefined`.
- `saveAs` set → the item becomes a copy of `x` (or `{ value: x }` when `x` is not a plain object)
  with `[saveAs]: r`, `null` when `r` is `undefined`.

The output is `{ items }` in input order, the shape every other `@w6w/list` action returns, so
`nodes.<id>.output.items` binds straight into a downstream list step. Iterations are recorded as for
`foreach`.

### Conformance (additive)

An engine MUST, with `enrich` over `[{ id: 1, name: "Jazz" }]`, body `[score]` and
`saveAs:
"match"`, output `{ items: [{ id: 1, name: "Jazz", match: <score's output> }] }`; with
`saveAs` empty, output `{ items: [<score's output>] }`; over `[]`, run no body step and output
`{ items: [] }`; and fail `param_invalid` for non-array `items` before any body step. Reference
tests: `w6w-workflow` `tests/list_enrich_test.ts`.

## Amendment — 2026-12-04: a trigger node reached mid-run — `context.awaitEvent`

> Additive. A workflow, an engine or a host that does not use the hook keeps today's behaviour
> exactly: a trigger node reached in the middle of a run executes as an ordinary step.

A trigger node is usually where a run starts. Wired after other steps, it is an event the run has to
**wait for**: a `@w6w/form` placed after a list is a person picking from that list, and the run
cannot go on until they answer. The engine hands such a node to the host through one optional
`WorkflowContext` hook:

```ts
interface AwaitEventRequest {
  stepId: string;
  app: string;
  action: string;
  params: Record<string, unknown>; // the node's resolved `with`
  resumeToken: string;             // `await:<runId>:<stepId>`, the same on every pass
}
type AwaitEventOutcome = { arrived: unknown } | { suspend: true };

awaitEvent?(req: AwaitEventRequest): Promise<AwaitEventOutcome | undefined>;
```

- **When it is asked.** For a step that `isTriggerNode`, after its `with` resolves, and only when
  the step is neither the run's fired `entry` nor a partial run's `startFrom.node`. Those two ARE
  the event that started the run and are never awaited.
- **`suspend`.** The node is recorded `running` (not finished) and the run returns `queued` with the
  request's `resumeToken`, as a `wait` does. Downstream steps do not run.
- **`arrived`.** The value is the node's output and the node `succeeded`. Its downstream runs. A
  host answers this on the resumed pass, once the event is in.
- **`undefined`, or no hook.** The node runs as an ordinary step (the behaviour before this
  amendment).
- **A throw** fails the node like a failing step, with no suspend.

Resuming is the ordinary `engine.resume` over the run's checkpoints: steps already `succeeded` are
not run again, and the awaited node, still `running`, is asked again with the same `resumeToken`.

### Conformance (additive)

For A → F → Z with F a trigger node and the run fired at a root other than F, an engine with an
`awaitEvent` that answers `suspend` MUST return `queued` with F `running` and Z not run. Resumed
with an answer of `{ arrived: v }`, it MUST record F `succeeded` with output `v`, run Z, and not run
A again. Fired with `entry: "F"`, or started at `startFrom.node: "F"`, it MUST NOT ask. Reference
tests: `w6w-workflow` `tests/await_event_test.ts`.
