# RFC: Node Types & Routing

**Status:** Draft **Author:** w6w **Date:** 2026-07-09

## Summary

A workflow is a graph of **nodes** and **edges**. This RFC gives every node an explicit _kind_,
defines the _routing_ rule that maps a node to the processor that executes it, and reserves an
**internal pseudo-app** namespace (`@w6w/*`) for nodes the platform executes itself — flow control,
an inline-script runner, a data node, and triggers. It also promotes the **trigger** to a
first-class node kind and specifies the **per-node execution** contract: each node runs as an
individually addressable unit that records a **node-run** object.

It sits between [`action.md`](./action.md) (which owns the `type: "control"` action) and
[`workflow.md`](./workflow.md) / [`engine.md`](./engine.md) (which own the graph and its execution).

## Motivation

Today a step's kind is _implicit_: the engine decides "is this a control node?" by string-matching
`uses.app === "@w6w/control"`, and everything else is assumed to be a registered app. As the palette
grows — flow controls, a script runner, a data node, triggers — that single implicit branch does not
scale:

- There is no declared way to say _what a node is_ or _who executes it_.
- Internal behaviors (an `if`, a `loop`, "run this JS") have no home. They are neither registered
  apps nor, today, anything the host can dispatch.
- Triggers are modeled only as a `Workflow.trigger` field, not as nodes, even though the editor
  draws them on the canvas and users reason about them as the graph's entry point.
- A run executes as one opaque process. There is no per-node execution unit to start/stop, meter,
  retry, or scale independently.

## Goals

- A closed set of **node kinds** with a deterministic **routing** rule from a node to its processor.
- A reserved **internal pseudo-app** namespace so internal behaviors are dispatched through the
  _same_ invocation seam as apps (`ctx.invoke`), not a parallel code path.
- A first-class, required **trigger** node kind, with **manual** as the first system trigger.
- A **per-node execution** contract and a **node-run** record (start/end state, output, next-node
  refs, timing) so a node is an addressable, observable unit.

## Non-Goals

- The app manifest, action, param, and connection shapes — see their RFCs.
- App-declared triggers and subscription delivery — see [`trigger.md`](./trigger.md). This RFC adds
  only **system** triggers (manual).
- Re-architecting the reference engine's in-process run loop. The per-node execution contract is
  defined here and exposed as a host primitive; migrating the orchestrator to drive nodes
  _exclusively_ through it is a follow-up.
- Secure multi-tenant JS execution hardening beyond a deny-all sandbox.

## Concept

### Node kinds

Every node in a workflow has exactly one kind, **derived from `uses.app`**:

| Kind       | `uses.app`                 | Executed by                              | Examples                               |
| ---------- | -------------------------- | ---------------------------------------- | -------------------------------------- |
| `app`      | a registered app id        | app runtime (`registry.load` → `invoke`) | `io.w6w.sendgrid` · `send-email`       |
| `control`  | `@w6w/control`             | **host** (decision) + engine (traversal) | `if` · `foreach` · `parallel` · `wait` |
| `internal` | `@w6w/script`, `@w6w/data` | the **host's internal API**              | run JS · set typed vars                |
| `trigger`  | `@w6w/trigger`             | the host (entry node)                    | `manual`                               |

`control` and `internal` are both **internal pseudo-apps** — reserved ids in the `@w6w/*` namespace
with no registry entry. **Every node — apps and controls alike — routes through the one invoke
seam.** A control node is an app too: its _decision_ (did the `if` match? what are the `foreach`
items?) is computed by the host via `invokeAction`, exactly like an app action; the engine keeps
only the resulting _traversal_ (running the `then`/`else`/`body`/`branches` sub-blocks, skipping
downstream edges, suspending on `wait`). `internal` and `trigger` are leaf computations the host
runs with no traversal at all.

### Routing

Routing is a pure function of `uses.app`, applied uniformly to every node:

```
route(node):                                  // in the host's invokeAction
  if isInternalApp(node.uses.app)  -> host internal processor   (@w6w/control decision,
                                                                  @w6w/script, @w6w/data, @w6w/trigger)
  else                             -> app runtime (registry.load → invoke)

isInternalApp(app) = app starts with "@w6w/"    // reserved namespace
```

Every node's action reaches the host the same way: the engine (or the per-node endpoint) calls
`ctx.invoke` / `invokeAction`, which inspects the app id and dispatches to an internal handler when
it is reserved, else to the registry. This is the single routing choke point — there is no parallel
code path for controls.

### Reserved internal pseudo-apps

| Id             | Action(s)                           | Input (`with`)        | Output (decision/value)    | Processor                    |
| -------------- | ----------------------------------- | --------------------- | -------------------------- | ---------------------------- |
| `@w6w/control` | `if`, `foreach`, `parallel`, `wait` | control-specific      | `{matched}`/`{items}`/…    | host (engine does traversal) |
| `@w6w/script`  | `run`                               | `{ code, input? }`    | script return value        | host sandbox                 |
| `@w6w/data`    | `set`                               | `{ vars: DataVar[] }` | `{ <key>: <typed value> }` | host                         |
| `@w6w/trigger` | `manual`                            | `{}`                  | the start payload          | host (entry)                 |

`DataVar = { key: string; type: "string"|"number"|"boolean"|"array"|"json"; value: unknown }`. The
`type` is an editor hint; the host passes `value` through unchanged (an `array` row's value is a
JSON array).

The `@w6w/` prefix is reserved: no registered app id may begin with it.

## Shape

A node is a `Step` (the graph's vertex) plus the kind derived from its `uses.app`. No new field is
added to the wire model — the kind is _computed_, keeping `manifestVersion: "2"` workflows valid.

```json
{
  "manifestVersion": "2",
  "id": "wf_demo",
  "name": "demo",
  "trigger": { "type": "manual" },
  "steps": [
    { "id": "start", "uses": { "app": "@w6w/trigger", "action": "manual" } },
    {
      "id": "shape",
      "uses": { "app": "@w6w/script", "action": "run" },
      "with": { "code": "return { ok: true, at: input };" }
    },
    {
      "id": "vars",
      "uses": { "app": "@w6w/data", "action": "set" },
      "with": { "vars": [{ "key": "env", "type": "string", "value": "prod" }] }
    },
    {
      "id": "notify",
      "uses": { "app": "io.w6w.sendgrid", "action": "send-email", "connection": "conn_123" },
      "with": { "to": { "$": "steps.vars.output.env" } }
    }
  ],
  "edges": [
    { "from": "start", "to": "shape" },
    { "from": "shape", "to": "vars" },
    { "from": "vars", "to": "notify" }
  ]
}
```

### Field reference (derived, not stored)

| Field  | Type                                      | Required     | Description                                      |
| ------ | ----------------------------------------- | ------------ | ------------------------------------------------ |
| `kind` | `"app"｜"control"｜"internal"｜"trigger"` | ✅ (derived) | Computed from `uses.app`; selects the processor. |

## Ports & cardinality

By default a node has **one** input port and **one** output port: it accepts a single incoming edge
and exposes a single outgoing port. A node MAY declare a different **cardinality** through an
**optional** `ports` object on its `Step`:

```json
{
  "id": "join",
  "uses": { "app": "@w6w/control", "action": "aggregate" },
  "ports": { "in": 3, "out": 1 },
  "with": { "mode": "array" }
}
```

### Field reference (stored)

| Field       | Type   | Required | Description                                                                                                           |
| ----------- | ------ | -------- | --------------------------------------------------------------------------------------------------------------------- |
| `ports`     | object | ⬜       | Declared port cardinality. Omitted ⇒ `{ in: 1, out: 1 }`.                                                             |
| `ports.in`  | number | ⬜       | Max incoming edges this node accepts. Defaults to `1`. `> 1` opts the node into accepting **multiple** inbound edges. |
| `ports.out` | number | ⬜       | Number of outgoing ports this node exposes. Defaults to `1`.                                                          |

Semantics:

- **Omitted ⇒ `{ in: 1, out: 1 }`.** The default reproduces today's single-in / single-out step
  exactly, so `ports` is purely opt-in.
- `in > 1` declares a **fan-in** node — one that accepts more than one incoming edge (e.g. a
  flow-control aggregator that joins several upstream branches; see
  [`@w6w/control` · `aggregate`](./action.md#w6wcontrol--aggregate)).
- `out` defaults to `1`; a node exposes one outgoing port unless it declares otherwise. (Branching
  controls like `if`/`foreach`/`parallel` route through their sub-block semantics rather than raw
  out-ports; `out` describes the node's static port count, not its dynamic fan-out.)
- Authoring tools render the declared number of ports on the node — one input handle when `in: 1`, a
  multi-input handle when `in > 1`, and likewise for outputs.

**Additive & backward-compatible.** `ports` is a new **optional** field; workflow definitions are
JSON, so existing `manifestVersion: "2"` workflows — every one of which is implicitly single-in /
single-out — remain valid and unchanged with **no migration**. A host that does not understand
`ports` reads a step as `{ in: 1, out: 1 }`, which is exactly the pre-existing behavior.

## Triggers as nodes

Every workflow **must** have a trigger. A workflow with no declared `trigger` is treated as
**manual** (`{ type: "manual" }`) — the host defaults it at registration so the invariant always
holds.

A trigger is also drawn as a node (`uses.app === "@w6w/trigger"`) — the graph's entry point.
Executing a trigger node yields the run's start payload (for `manual`, an empty object or
caller-supplied input), which downstream nodes read as `steps.<triggerId>.output`. The
`Workflow.trigger` field and the trigger node are two views of the same fact; the field is
authoritative for _how a run is launched_ (see [`trigger.md`](./trigger.md)), the node is its
position in the DAG.

Only **manual** is defined here. `schedule` and `event` remain as in [`trigger.md`](./trigger.md);
app-declared triggers are out of scope.

## Per-node execution & node-run objects

A node is an individually addressable unit of execution. The host exposes a primitive to execute
**one** node against a supplied **start state** and record the result — enabling start/stop, tight
quality control, metering, and independent scaling.

### Contract

```
executeNode(workflow, nodeId, startState) -> NodeRun
```

1. Resolve the node and its `with` against `startState` (expression bindings like
   `{ "$": "steps.x.output.y" }` read from the state; literals pass through).
2. Route by `uses.app` and run the node's operation with the resolved input.
3. Merge the node's output into the state under `steps.<nodeId>.output`, yielding the **end state**.
4. Compute **next** — the node ids to run next. For most nodes this is the node's outgoing edges; a
   flow-control node may narrow or reorder it (e.g. `if` picks the matched branch). `next` is an
   **array** so `foreach`/`parallel` fan-out and multi-target routing are expressible.

### NodeRun

| Field                      | Type                      | Description                                 |
| -------------------------- | ------------------------- | ------------------------------------------- |
| `id`                       | string                    | Synthetic node-run id.                      |
| `workflowId`               | string                    | Owning workflow.                            |
| `nodeId`                   | string                    | The node executed.                          |
| `runId`                    | string｜null              | Enclosing workflow run, when part of one.   |
| `status`                   | `"succeeded"｜"failed"`   | Terminal outcome.                           |
| `startState`               | object                    | The incoming state.                         |
| `endState`                 | object                    | The state after merging this node's output. |
| `output`                   | unknown                   | The node's operation result.                |
| `error`                    | `{ code, message }`｜null | Set on failure.                             |
| `next`                     | string[]                  | Node ids to execute next.                   |
| `startedAt` / `finishedAt` | timestamp                 | Timing.                                     |

A node-run is the atomic execution record. It complements `node_executions` (per-step checkpoints
inside an orchestrated run): the orchestrator's long-term direction is to drive a run _as_ a
sequence of node-runs.

## Conformance

A host claiming this RFC MUST:

- Reject registration of an app whose id begins with `@w6w/`.
- Route **every** node by `uses.app` per **Routing** through one invoke seam — controls included: a
  `@w6w/control` node's decision is computed by the host, not a separate engine path.
- Default a trigger to `{ type: "manual" }` when a registered workflow declares none.
- Execute `@w6w/script`·`run` with no ambient authority (no network, filesystem, or environment
  access).
- Record a NodeRun for each per-node execution with start/end state and `next`.

## Resolved questions

| Question                                                                             | Decision                                                                                                                                |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Should `@w6w/control` route through the host seam rather than staying engine-native? | **Yes.** A control node's _decision_ is computed by the host via `invokeAction` (uniform routing); the engine keeps only the traversal. |

## Open questions

1. Does `@w6w/script` need a declared output schema for downstream `{ "$": … }` binding, or is it
   always dynamic?
2. Should `next` carry edge labels (e.g. `then`/`else`) rather than bare ids?
3. Should the orchestrator drive a run _as_ a sequence of per-node HTTP executions (start/stop,
   independent scaling) rather than one in-process loop calling `invokeAction`? The routing is
   already uniform; this is a deployment-topology change.

## Status ladder

- `Draft` — under active design; fields and shape may change without notice.
- `Review` — proposal is feature-complete; soliciting feedback before freeze.
- `Final` — frozen for the current `manifestVersion`.
- `Superseded` — replaced by another RFC; carry a pointer to its successor.

## Amendment — 2026-07-23: the `@w6w/call` host node (F-3)

> This section is **additive** to the node kinds, routing, and reserved-pseudo-app tables above; it
> introduces no breaking change. It reserves one more id in the `@w6w/*` namespace and routes it
> through the existing single invoke seam. It is a self-contained addition alongside
> [Ports & cardinality](#ports--cardinality) — the two amend independent parts of this RFC.

`@w6w/call` is a new **internal host node**: an `@w6w/*` pseudo-app the platform executes itself to
**invoke a `Callable`** — a reference to either a [Function](./function.md) or a
[Workflow](./workflow.md) (see the [Endpoint RFC · Callable](./endpoint.md#callable)). It is the
in-graph caller for one workflow calling another workflow, or a workflow calling a Function, as a
single step. Like `@w6w/control`, `@w6w/script`, `@w6w/data`, and `@w6w/trigger`, it is a **host**
node with host capabilities — **not** a sandboxed `packages/apps` app. No registered app id may
begin with `@w6w/`, so `@w6w/call` can never collide with a catalog app.

### Kind & routing

`@w6w/call` slots into the existing tables as an **internal** kind that routes through the one
invoke seam — there is no parallel code path:

| Kind       | `uses.app`  | Executed by                 | Examples                    |
| ---------- | ----------- | --------------------------- | --------------------------- |
| `internal` | `@w6w/call` | the **host's internal API** | call a Function or Workflow |

Routing is unchanged: `isInternalApp("@w6w/call")` is `true` (reserved `@w6w/` prefix), so
`ctx.invoke` / `invokeAction` dispatches it to the host's internal processor rather than the
registry. That processor routes the node to a **new host capability**,
[`ctx.invokeCallable`](./invocation.md#amendment--2026-07-23-the-ctxinvokecallable-seam-f-3),
exactly as an app action routes to `ctx.invoke` and a function-step routes to `ctx.invokeFunction`.

### Reserved internal pseudo-app

| Id          | Action(s) | Input (`with`)                                | Output                                                             | Processor                   |
| ----------- | --------- | --------------------------------------------- | ------------------------------------------------------------------ | --------------------------- |
| `@w6w/call` | `call`    | `{ target: Callable, input?, wait: boolean }` | `wait` ⇒ the sub-run output · `no-wait` ⇒ a run handle `{ runId }` | host (`ctx.invokeCallable`) |

- `target` is a **Callable** (`{ kind:"function"; function } | { kind:"workflow"; workflow }`),
  resolved within the **same project** as the calling workflow (HITL-D). It is independent of
  `wait`.
- `input` is the resolved payload passed to the target (the same shape a Function's `inputs` or a
  Workflow run's start payload expects). Expression bindings (`{ "$": "steps.x.output.y" }`) resolve
  against the run scope like any other node's `with`.
- `wait: boolean` is a **per-node** choice (HITL-5), independent of whether `target` is a Function
  or a Workflow:
  - **`wait: true`** — block until the sub-run (Function **or** Workflow) completes, then merge its
    output into the parent graph under `steps.<nodeId>.output`, readable by downstream
    `{ "$": "steps.<id>.output.…" }` expressions. This is the new **synchronous-await-subrun**
    semantic resolved in the
    [Endpoint RFC](./endpoint.md#amendment--2026-07-23-per-node-waitno-wait-f-3).
  - **`wait: false`** — return a **run handle** (`{ runId }`) immediately and continue the parent
    graph without blocking; the caller polls `GET /runs/:id` for progress and the terminal result.

The host stays the boundary owner: the engine never loads a Function or Workflow, resolves a
connection, or touches the sandbox — it asks `ctx.invokeCallable`. This mirrors how a normal step
never sees credentials and asks `ctx.invoke`.

### Conformance (additive)

A host that implements `@w6w/call` MUST:

- Classify a node whose `uses.app === "@w6w/call"` as an **internal** kind and route it through the
  one invoke seam to `ctx.invokeCallable` — never by loading the target inside the engine.
- Resolve `target` to a Callable in the **same project** as the calling workflow and reject a
  cross-project target (HITL-D).
- Honor the per-node `wait` flag: on `wait: true`, await the sub-run and expose its output as the
  node's `output`; on `wait: false`, return `{ runId }` without awaiting.

## Amendment — 2026-08-11: the `@w6w/document` host node (F-3)

> This section is **additive** to the node kinds, routing, and reserved-pseudo-app tables above; it
> introduces no breaking change. It reserves one more id in the `@w6w/*` namespace and routes it
> through the existing single invoke seam — it adds **no** new host capability, so unlike the
> 2026-07-23 triple it has no companion amendment in [`invocation.md`](./invocation.md). It is a
> self-contained addition alongside
> [Amendment — 2026-07-23: the `@w6w/call` host node](#amendment--2026-07-23-the-w6wcall-host-node-f-3)
> — the two reserve independent ids and amend nothing of each other.

`@w6w/document` is a new **internal host node**: an `@w6w/*` pseudo-app the platform executes itself
to **read one document, by key, from the run's own document store**. It is the in-graph way to pick
a document _at run time_: its `key` is an ordinary expression-capable `with` value, so it can come
from a trigger input or an upstream step's output — which the static `documents.<key>` path in the
run scope (see the [Workflow RFC](./workflow.md#run-scope-roots)) cannot express. Like
`@w6w/control`, `@w6w/script`, `@w6w/data`, `@w6w/trigger` and `@w6w/call`, it is a **host** node
with host capabilities — **not** a sandboxed `packages/apps` app. No registered app id may begin
with `@w6w/`, so `@w6w/document` can never collide with a catalog app.

Its output is data like any other step's, and its usual companion is a `render` part in a downstream
step's `with` pointing at `steps.<id>.output.content` — the document's `{{ }}` placeholders are
rendered by the engine's expression pass, not by this node (see
[Workflow RFC — the multipart expression envelope and the `render` part
kind](./workflow.md#amendment--2026-08-11-the-multipart-expression-envelope-exprvalue-and-the-render-part-kind-f-3)).
`@w6w/document` is **read-only in v1**: `get` is its only action, and there is no `set` or `upsert`.

### Kind & routing

`@w6w/document` slots into the existing tables as an **internal** kind that routes through the one
invoke seam — there is no parallel code path:

| Kind       | `uses.app`      | Executed by                 | Examples               |
| ---------- | --------------- | --------------------------- | ---------------------- |
| `internal` | `@w6w/document` | the **host's internal API** | read a document by key |

Routing is unchanged: `isInternalApp("@w6w/document")` is `true` (the reserved `@w6w/` prefix), so
`ctx.invoke` / `invokeAction` dispatches it to the **host's internal node processor** — the same
processor that runs `@w6w/script` and `@w6w/data` — rather than to the registry. The engine never
reads the document store itself; it asks the host through the seam it already uses for every node.

### Reserved internal pseudo-app

| Id              | Action(s) | Input (`with`) | Output                     | Processor |
| --------------- | --------- | -------------- | -------------------------- | --------- |
| `@w6w/document` | `get`     | `{ key }`      | `{ key, format, content }` | host      |

- `key` is an ordinary **expression-capable** string: it resolves against the run scope exactly like
  any other `with` value, so `{ "$": "steps.start.output.template" }` and a multipart `ExprValue`
  are both valid and a literal string is the degenerate case. The resolved string names the
  document's `key` — not its id.
- **There is no `project` param.** The document is resolved under the run's own
  `(tenant, subject, project)` — the workflow's own project — never a caller-supplied one. A
  run-time string naming a project would arrive at the store as data and let one run read another
  project of the same tenant; the run's own project is the only scope this node needs.
- The output is `{ key, format, content }`: `key` echoes the resolved key, `format` is the stored
  document's format, and `content` is the document's body — the **parsed JSON** when `format` is
  `"json"`, the raw string otherwise. Downstream reads it as
  `{ "$": "steps.<id>.output.content.body" }`, or `{ "$": "steps.<id>.output.content" }` for a
  non-JSON document. The parsed content is deliberately **not** spread at the top level: a document
  whose own JSON carries a `key` or a `format` field would collide with the envelope if it were.

### Open/closed seam

`@w6w/document` sits on the same open/closed boundary as `@w6w/call` and `ctx.invoke` (STRATEGY
§5.1). The **contract** — the `@w6w/document` node kind and its reserved id constant — is declared
in the open `@w6w/workflow-types` and surfaced by `@w6w/ui`; the **implementation** (document-store
access, project scoping, entitlement) is provided by the **closed server host**. No capability
implementation crosses the seam: the engine holds only the reserved id and routes to the host, so
the OSS engine stays host-free while the private host owns how a document is actually found — the
identical split already used for `ctx.invoke`, `ctx.invokeFunction` and
[`ctx.invokeCallable`](./invocation.md#amendment--2026-07-23-the-ctxinvokecallable-seam-f-3).

### Conformance (additive)

A host that implements `@w6w/document` MUST:

- Classify a node whose `uses.app === "@w6w/document"` as an **internal** kind and route it through
  the one invoke seam to the host's internal node processor — never by reading the document store
  inside the engine.
- Resolve `with.key` against the run scope before the node runs, exactly as it resolves any other
  `with` value, and treat the resolved string as the document's `key`.
- Resolve the document under the **run's own** `(tenant, subject, project)`, and accept no
  caller-supplied project.
- Return `{ key, format, content }` on success, with `content` the parsed JSON when `format` is
  `"json"` and the raw string otherwise.
- **Fail the step** when no document matches the resolved key, with an error whose message
  **contains that key** — never a success carrying an empty or null output.
- Reject a `@w6w/document` node naming any action other than `get`. The node is read-only in v1; a
  host MUST NOT add a `set` or `upsert` action under this id.

## Amendment — 2026-08-20: the call-depth bound on `@w6w/call` (F-3)

> This section is **additive** to the
> [`@w6w/call` amendment](#amendment--2026-07-23-the-w6wcall-host-node-f-3) above; it introduces no
> breaking change and reserves no new id. It narrows one thing that amendment left open: nothing in
> it bounds how deep a `@w6w/call` chain — or a Function-arm step, which shares the same
> `ctx.invokeFunction` seam — may go. Grepping this file
> (`grep -n "@w6w/call\|invokeCallable\|sub-run" core/rfcs/node-types.md | awk -F: '$1>=276 &&
> $1<=340'`)
> surfaces every line of that section touching the mechanism; of those, the following state or imply
> an unbounded chain because they describe a hop being dispatched without ever naming a limit on how
> many may compose:
>
> - `:286` — "the in-graph caller for **one workflow calling another workflow**" describes
>   composition with no stated bound on how many hops may chain.
> - `:310` — the request-shape row (`{ target: Callable, input?, wait: boolean }`) carries no depth
>   or fuel field of any kind.
> - `:319` — `wait: true` "**block[s] until the sub-run … completes**" with no stated ceiling on how
>   many nested `wait: true` hops that block may stack.
> - `:323-324` — `wait: false` "**return[s] a run handle … immediately**" and the parent
>   "**continue[s] … without blocking**" — the exact shape that lets a self-referencing no-wait
>   chain flood the run queue silently, unbounded, rather than blow a stack.
> - `:332-339` — the full conformance MUST list obligates routing, project-scoping, and the `wait`
>   contract, but states no obligation to bound composition depth at all.
>
> The remaining grep hits (`:276`, `:283-285`, `:289`, `:293`, `:298`, `:300`, `:303`, `:312`,
> `:327`) are structural — a title, a table header, a routing statement, or the boundary-owner
> paragraph — and neither state nor imply a bound one way or the other; they are listed here for
> completeness of the grep, not because they assert anything about depth.

A host that implements `@w6w/call` — and, identically, a Function-arm step (`ctx.invokeFunction`,
the same seam a plain `{ uses: { function } }` step and a `@w6w/call` function target both dispatch
through) — MUST bound the **composition depth** of a chain:

- Every hop increments a `callDepth` counter by exactly one: a `@w6w/call` step dispatching to
  either a Workflow or a Function target, and a Function-arm step, are each one hop. The counter is
  **not** part of the node's own `with`/`input` — it travels with the dispatch, not with
  author-supplied, forgeable data.
- A hop whose depth would exceed the bound is **refused before dispatch** — no Function runs, no run
  is enqueued, no sub-run executes — with a distinct, recognisable error (host-side:
  `call_depth_exceeded`). The refusal MUST map to a 4xx status, never 5xx: an intermediary that
  replaces an origin 5xx with an opaque error page (e.g. Cloudflare's CORS-less HTML substitution)
  would otherwise turn a deliberate, bounded refusal into an unexplained "failed to fetch".
- The bound is **host-configurable** with a default of **16** (the reference implementation reads
  `W6W_MAX_CALL_DEPTH`, falling back to 16 when absent, unparseable, or less than 1).
- The bound MUST be enforced identically whether the hop that reaches the limit is a `wait: true`
  (synchronous, in-process) or `wait: false` (enqueue-and-return) `@w6w/call` dispatch — the depth
  MUST survive an enqueue hop, not just an in-process call stack. Without that, a self-referencing
  `wait: false` chain never blows a stack; it floods the run queue silently until resources are
  exhausted, which is the dangerous shape this bound exists to catch.
- This bound is orthogonal to, and does not replace, a host's own static cycle detection over a
  **single** workflow's own graph (e.g. a topological-sort check over one workflow's declared node
  edges): that check cannot see a `@w6w/call` target named as a string inside a node's `with`
  payload, so it catches a different class of mistake than this bound does.

**Deliberately out of scope for this amendment — a per-root-run fuel budget.** A depth counter
bounds how DEEP a chain nests; it does not bound how WIDE a shallow chain fans out — sixteen sibling
`wait: false` calls at depth 1, each fanning out sixteen more at depth 2, is still only depth 2 and
produces 256+ enqueued runs. Closing that residue needs a shared budget threaded across the whole
call tree (e.g. a `root_run_id` and a per-root counter), which is a materially larger change (a new
identity column, a shared/atomic counter, and a decision about where that counter lives and how it
is charged) than the in-process, per-hop counter this amendment specifies. It is deliberately
deferred rather than built speculatively alongside this bound.

The rest of this RFC — including every line the blockquote above enumerates — stands unedited: this
amendment adds a bound: it does not withdraw, contradict, or need any prior line to be rewritten,
because none of them claimed a chain was unbounded; they simply predated the question.

## Amendment — 2026-08-29: `yaml` documents parse into a document node's `content` (F-3)

> This section is **additive** to the
> [`@w6w/document` host node amendment](#amendment--2026-08-11-the-w6wdocument-host-node-f-3) above;
> it introduces no breaking change and reserves no new id. Unlike the 2026-08-20 amendment above, it
> **does** supersede a claim made twice in that section's own text — found by grep, not memory:
> `/usr/bin/grep -n 'parsed JSON' rfcs/node-types.md` returns exactly two hits at authoring time,
> `:396-397` ("the **parsed JSON** when `format` is `"json"`, the raw string otherwise") and
> `:424-425` ("Return `{ key, format, content }` on success, with `content` the parsed JSON when
> `format` is `"json"` and the raw string otherwise"). Both said `content` is the raw string for
> every format other than `json`; that is no longer true for `format: "yaml"`. The rest of the RFC
> is unaffected, but it does **not** stand unedited in exactly those two places.

A `format: "yaml"` document's `content` is now **parsed YAML** (`@std/yaml`, `{ schema: "core" }`),
of the identical shape as the pre-existing `json` rule beside it: a successful parse replaces
`content`; a parse failure falls back to the raw string rather than failing the step.
`text`/`markdown`/`html` still land verbatim, unconditionally — this amendment narrows only the
`json`-or-raw-string claim, for the one additional format.

**The empty-document consequence.** `parse("")`, `parse("# comment only")` and `parse("\n")` all
return `null` under `@std/yaml` (`{ schema: "core" }`), so a blank or comment-only `format: "yaml"`
document's `content` is now `null` — not the raw (empty or whitespace) string a `text`/`markdown`
document with the same bytes would still produce. This is a deliberate, fail-loud consequence of
giving `yaml` the _identical_ shape as `json` (an empty or malformed `json` document's degenerate
cases were never special-cased either): a host MUST NOT add a `null`-guard that falls back to the
raw string for `yaml` alone, since that would make the two parsed formats disagree on how they
handle their own degenerate input — precisely the class of silent format-branch drift this amendment
exists to close off.

### Conformance (additive)

A host that implements `@w6w/document` MUST additionally:

- Return `{ key, format, content }` with `content` the parsed **YAML** when `format` is `"yaml"` and
  it parses, the raw string on a parse failure — the identical shape as the pre-existing `json`
  rule, independently implemented rather than through a shared parser module (the host's
  document-node code and its run-scope seed code sit on either side of the `api`/`bll` layering
  boundary, ADR-0001).
- Parse a `format: "yaml"` document under a schema equivalent to `@std/yaml`'s `"core"` schema — one
  that keeps a top-level YAML merge key (`<<`) literal rather than folding it — so that a host's
  parsed `content` and any client-side field picker mirroring this gate agree on which keys a `yaml`
  document declares.
- Treat a parse that succeeds with the value `null` (a blank or comment-only `format: "yaml"`
  document) as a successful parse, not a parse failure: `content` is `null`, never the raw string,
  in that case.

## Amendment — 2026-08-29: the `@w6w/template` host node (F-3)

> This section is **additive** to the node kinds, routing, and reserved-pseudo-app tables above; it
> introduces no breaking change. It reserves one more id in the `@w6w/*` namespace and routes it
> through the existing single invoke seam — it adds no new host capability beyond that one node, and
> amends nothing any prior amendment in this file states.

`@w6w/template` is a new **internal host node**: an `@w6w/*` pseudo-app the platform executes itself
to compile a Handlebars `template` string against a bound `values` object and return the rendered
string. Its purpose is portability: a workflow author writes one template with workflow-agnostic
placeholder names (`{{customer_name}}`, `{{order_id}}`), then binds each placeholder's _value_ per
use — a trigger's payload in one workflow, an upstream step's output in another — without touching
the template text itself. Like `@w6w/control`, `@w6w/script`, `@w6w/data`, `@w6w/trigger`,
`@w6w/call` and `@w6w/document`, it is a **host** node with host capabilities — not a sandboxed
`packages/apps` app. No registered app id may begin with `@w6w/`, so `@w6w/template` can never
collide with a catalog app.

### Kind & routing

| Kind       | `uses.app`      | Executed by                 | Examples                     |
| ---------- | --------------- | --------------------------- | ---------------------------- |
| `internal` | `@w6w/template` | the **host's internal API** | render a Handlebars template |

Routing is unchanged: `isInternalApp("@w6w/template")` is `true` (the reserved `@w6w/` prefix), so
`ctx.invoke` / `invokeAction` dispatches it to the **host's internal node processor** — the same
processor that runs `@w6w/script`, `@w6w/data` and `@w6w/document` — rather than to the registry.
`classifyNode` needs no new arm to recognise it: it already classifies every `@w6w/*`-prefixed id as
`internal` through `isInternalApp`, and `@w6w/template` is one more id under that same prefix, not a
new branch in that function.

### Reserved internal pseudo-app

| Id              | Action(s) | Input (`with`)         | Output       | Processor |
| --------------- | --------- | ---------------------- | ------------ | --------- |
| `@w6w/template` | `render`  | `{ template, values }` | `{ result }` | host      |

- `template` is a Handlebars template string. Placeholder names are workflow-agnostic — a template
  is written once and reused across workflows whose upstream shapes differ, which is the property
  this node exists to give an author.
- `values` is an ordinary object, resolved against the run scope before the node runs exactly like
  any other `with` value — a whole upstream step's output, or a trigger's payload, may be bound to
  it directly. Each top-level key of `values` becomes a top-level placeholder root the template may
  reference (`{{data.to}}` reads `values.data.to`).
- The output is `{ result }`, where `result` is the rendered string. Downstream reads it as
  `{ "$": "steps.<id>.output.result" }`.

### Open/closed seam

`@w6w/template`'s seam argument is `@w6w/script`'s, not `@w6w/document`'s. It needs **no**
privileged host resource — no database, no tenant/project scope — the `render` action is a pure
function of its two inputs. It sits on the closed side of STRATEGY §5.1 for a different reason:
compiling a caller-authored `template` string means compiling a caller-authored **function**
(Handlebars' `compile()` does `new Function` under the hood), and `values` can carry
attacker-influenced run data (a webhook payload, bound through the picker). That is a **sandboxing**
question, not a data-access one — the same risk shape `@w6w/script` already carries, and the reason
`@w6w/template` needs its own dedicated sandbox rather than running in-process the way
`@w6w/data`/`@w6w/http` do. The **contract** — the `@w6w/template` node kind and its reserved id
constant — is declared in the open `@w6w/workflow-types` and surfaced by `@w6w/ui`; the
**implementation** (the sandboxed compile/render mechanism) is provided by the **closed server
host**. No capability implementation crosses the seam: the engine holds only the reserved id and
routes to the host.

### Conformance (additive)

A host that implements `@w6w/template` MUST:

- Classify a node whose `uses.app === "@w6w/template"` as an **internal** kind and route it through
  the one invoke seam to the host's internal node processor — never by rendering inside the engine.
- Resolve `with.values` against the run scope before the node runs, exactly as it resolves any other
  `with` value, and pass the resolved object as `values`.
- **Fail the step** when the template references a value that resolves to undefined — never return a
  success carrying a blank substitution. The error's message MUST contain the missing key's name, so
  a run's failure names what was missing rather than merely that something was.
- Render `{{ }}` placeholders **HTML-escaped** and `{{{ }}}` placeholders **raw**. A host MUST NOT
  ship the opposite default (escaping `{{{ }}}` or leaving `{{ }}` unescaped): a template author
  relies on `{{ }}` being safe to place inside HTML output without a second thought.
- Reject a `@w6w/template` node naming any action other than `render`.

This amendment does not specify **how** a host compiles or sandboxes the template — that mechanism
is host implementation detail, deliberately deferred, and stays out of the conformance list above. A
conforming host may choose any sandboxing approach, provided it never renders in-process alongside
live connections and decrypted secrets.

## Amendment — 2026-09-19: the `language` param on `@w6w/script`·`run` (F-1)

> This section is **additive** to the node kinds, reserved-pseudo-app, and Conformance material
> above; it introduces no breaking change and edits none of the following, which **stand unedited**,
> superseded in reading by this amendment — identified here by table/row/column rather than
> reproduced verbatim, so that a whole-file search for any of their exact wording still returns
> exactly the one hit each already has today, proving none of the three moved:
>
> - the [Node kinds](#node-kinds) table's `internal` row, in its **Examples** column — two items
>   separated by a middle dot: running JavaScript code, then setting typed workflow variables;
> - the [Reserved internal pseudo-apps](#reserved-internal-pseudo-apps) table's `@w6w/script` row,
>   in its **Input (`with`)** column — a two-key object: a required `code` string and an optional
>   `input`;
> - the [Conformance](#conformance) section's bullet requiring a host to run `@w6w/script`'s `run`
>   action with no ambient authority, whose parenthetical names network, filesystem, and environment
>   access as the denied capabilities.
>
> None of the three is renamed, split, or excluded from this amendment's scope, this amendment names
> no fourth location, and it does not claim any of the three was itself edited — it restates and
> narrows their meaning in one place, deliberately without repeating their literal text anywhere in
> this file.

`@w6w/script`·`run` gains an optional `language` param: an enum, v1 values `"javascript"` and
`"python"`, defaulting to `"javascript"` when omitted. Its `with` shape is unchanged in cardinality
— still exactly the required code string plus the existing optional input, per the table above —
`language` is a third, optional sibling key on that same object, not a replacement for either
existing one. **Omitting `language` leaves every existing step's behaviour byte-identical to
today**: the node still runs its `code` as JavaScript, with the same input/output contract, the same
sandbox posture, and the same failure shape as before this amendment existed. A workflow authored
before this amendment, with no `language` key at all, is a valid `language: "javascript"` step under
it.

### Conformance (additive)

A host that implements the `language` param on `@w6w/script`·`run` MUST:

- Run `@w6w/script`'s `run` action under no ambient authority — no network, filesystem, or
  environment access — **as a property of the node, not of the JavaScript language alone**: the
  existing Conformance section's bullet on this point (above) binds identically whatever `language`
  says, for every v1 value including `"python"`.
- **Never** satisfy a non-`"javascript"` `language` by shelling out: a host MUST NOT invoke a real
  interpreter as a **subprocess**, nor otherwise hand step code OS-level process authority, to run a
  non-JavaScript step. `language` selects an execution mode inside the same no-ambient-authority
  sandbox the node already runs in — not a different privilege boundary.
- **Refuse an unrecognised `language` value before executing any code** — the same synchronous,
  pre-execution rejection this RFC already requires for the node's other malformed params (see the
  `@w6w/document` and `@w6w/template` amendments above), carrying the same error shape a host uses
  for its other internal-node param errors (the `{ code, message }` shape recorded on
  [NodeRun](#noderun) `.error`). A host never starts running step code on an unrecognised `language`
  and then fails partway through.
- Deny network access to the Python execution path in v1. This is a **deliberate v1 scoping
  decision**, not an inherent property of the Python language or of this RFC's sandbox model — a
  future amendment may widen it, and a host reading only this file MUST NOT treat the denial as
  permanent simply because no `language`-specific egress mechanism is specified here.

This amendment does not specify **how** a host executes non-JavaScript code — that mechanism (e.g.
which in-sandbox interpreter runs a `"python"` step) is host implementation detail, deliberately
deferred to the host's own engine work, exactly as this RFC already defers `@w6w/template`'s
compile/render mechanism above.

**Out of scope (F-5): no per-item execution mode.** `language` is a single axis selecting which
language a step's `code` runs as; it gains no second axis for "run once per item of a collection." A
workflow author who needs that wraps the `@w6w/script` step in a `foreach` sub-block — ordinary
graph composition already available via `@w6w/control`, not a property this amendment adds to
`language` itself. No spec field is added for a per-item mode.

## Amendment — 2026-10-07: unbounded `out`, `PortCount`, and field-wise ports resolution (P-1)

> This section is **additive**. It **supersedes** the following base text in
> [Ports & cardinality](#ports--cardinality), each quoted exactly; the base is left in place:
>
> 1. "By default a node has **one** input port and **one** output port: it accepts a single incoming
>    edge and exposes a single outgoing port."
> 2. Field-table row `ports`: "Omitted ⇒ `{ in: 1, out: 1 }`."
> 3. Field-table row `ports.in`: "Max incoming edges this node accepts. Defaults to `1`." (the `in`
>    default of `1` is **kept**; the type is now `PortCount`).
> 4. Field-table row `ports.out`: "Number of outgoing ports this node exposes. Defaults to `1`."
> 5. Semantics bullet "**Omitted ⇒ `{ in: 1, out: 1 }`.** The default reproduces today's single-in /
>    single-out step exactly".
> 6. Semantics bullet "`out` defaults to `1`; a node exposes one outgoing port unless it declares
>    otherwise." and its parenthetical "`out` describes the node's static port count, not its
>    dynamic fan-out."
> 7. "A host that does not understand `ports` reads a step as `{ in: 1, out: 1 }`, which is exactly
>    the pre-existing behavior." (a host that ignores `ports` now reads `{ in: 1, out: "many" }`;
>    since the engine never reads ports, runtime behavior is unchanged).
> 8. The field type `number` on `ports.in` / `ports.out` (now `PortCount`).
>
> Wherever the base text above asserts `out: 1`, read this amendment instead. Every other line of
> the base section, including the example and the "Additive & backward-compatible" paragraph, stands
> unedited, except as read through items 1–8.

### Types

```ts
type PortCount = number | "many";
interface Ports {
  in?: PortCount;
  out?: PortCount;
}
```

A `PortCount` is an integer ≥ 0 or the sentinel `"many"` (unbounded). The sentinel is the only
serialized spelling of "unbounded"; tools may use `Infinity` in memory but MUST NOT serialize it.

### Defaults and meaning

| Field | Absent ⇒ | Meaning                                                                                                                                       |
| ----- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `in`  | `1`      | Max inbound edges the node accepts. `0` = **no inbound edge** is accepted (a root/trigger-like node). `> 1` or `"many"` = fan-in.             |
| `out` | `"many"` | Max outgoing edges **per lane** (the success lane and the error lane are counted separately). A finite `out` is a cap; `"many"` is unbounded. |

So an omitted `ports` now means `{ in: 1, out: "many" }`: a step may feed any number of successors
(how they run is governed by [`Step.fanOut`](./workflow.md)), but still accepts one inbound edge.

### Resolution

Resolution is **field-wise**, per field, first present wins:
`Step.ports.x → Action.ports.x → App.ports.x → default`. An Action or App MAY declare `ports`
([action.md](./action.md), [app.md](./app.md)); a step-level field overrides only that field.

### Enforcement

Port counts are enforced by the **editor** and by **import validation** only. The engine never reads
`ports`; an edge past a finite `out` cap is refused at authoring/import time with a reason, not
silently dropped.

## Amendment — 2026-10-22: `NodeRun` versus `NodeExecution` (cross-reference)

> **Additive; no earlier sentence is edited.** Cross-reference to
> [Engine RFC — Amendment — 2026-10-22: run-record terms](./engine.md#amendment--2026-10-22-run-record-terms-are-nodes--nodeexecutionnodeid)
> and
> [Workflow RFC — Amendment — 2026-10-22: workflow vertices are `nodes`](./workflow.md#amendment--2026-10-22-workflow-vertices-are-nodes).

- [`NodeRun`](#noderun) **remains the executeNode record**, unchanged, with its `nodeId` field. It
  is not renamed.
- The run-state record is **`NodeExecution{nodeId}`**, held in canonical **`RunState.nodes`**; the
  wire also emits the `steps`/`stepId` aliases on read, and persisted columns are not renamed. These
  terms are stated once, in the Engine RFC.
- Wherever this file says "step" for a workflow vertex it means a **node** (`Workflow.nodes`;
  `steps.<id>` remains a permanent alias of `nodes.<id>`).

## Amendment — 2026-10-24: the `@w6w/model` host node (F-3)

> This section is **additive** to the node kinds, routing, and reserved-pseudo-app tables above; it
> introduces no breaking change. It reserves one more id in the `@w6w/*` namespace and routes it
> through the existing single invoke seam — the host performs the provider call, so, like the
> [2026-08-11 `@w6w/document` amendment](#amendment--2026-08-11-the-w6wdocument-host-node-f-3) and
> unlike the 2026-07-23 triple, it has no companion amendment in [`invocation.md`](./invocation.md).

`@w6w/model` is a new **internal host node**: an `@w6w/*` pseudo-app the platform executes itself to
talk to a **model provider** on the run's own account — one completion, a listing of a provider
connection's models, or a connection's remaining allowance. It is the in-graph way to call a model
_at run time_: its params are ordinary expression-capable `with` values, so the prompt can come from
a trigger input or an upstream step's output. Like `@w6w/control`, `@w6w/script`, `@w6w/data`,
`@w6w/trigger`, `@w6w/call`, `@w6w/document` and `@w6w/template`, it is a **host** node with host
capabilities — **not** a sandboxed `packages/apps` app. No registered app id may begin with `@w6w/`,
so `@w6w/model` can never collide with a catalog app.

Its output is data like any other step's: a downstream step reads
`{ "$": "steps.<id>.output.output" }` for the dialect-shaped result, or
`{ "$": "steps.<id>.output.usage" }` for the token accounting.

### Kind & routing

`@w6w/model` slots into the existing tables as an **internal** kind that routes through the one
invoke seam — there is no parallel code path:

| Kind       | `uses.app`   | Executed by                 | Examples                          |
| ---------- | ------------ | --------------------------- | --------------------------------- |
| `internal` | `@w6w/model` | the **host's internal API** | complete a prompt through a route |

Routing is unchanged: `isInternalApp("@w6w/model")` is `true` (the reserved `@w6w/` prefix), so
`ctx.invoke` / `invokeAction` dispatches it to the **host's internal node processor** — the same
processor that runs `@w6w/script`, `@w6w/data` and `@w6w/document` — rather than to the registry.
The engine never holds a provider credential and never performs the call itself; it asks the host
through the seam it already uses for every node.

### Reserved internal pseudo-app

| Id           | Action(s)                  | Input (`with`)                                      | Output                       | Processor |
| ------------ | -------------------------- | --------------------------------------------------- | ---------------------------- | --------- |
| `@w6w/model` | `complete`                 | `{ route }` **or** `{ model, connection }`, `input` | the completion envelope      | host      |
| `@w6w/model` | `list-models`, `allowance` | `{ connection }`                                    | `{ models }` / the allowance | host      |

- `route` names a **model route** on the run's own account. It is exactly one of the two ways to
  address a model: a `@w6w/model` step MUST carry **either** `route` **or** the `model` +
  `connection` pair, and a step carrying neither, or both, fails.
- `input` is the request body handed to the provider (e.g.
  `{ "messages": [{ "role": "user", "content": "…" }] }`, or the provider's native payload). It is
  expression-capable.
- `dialect` (`openai` | `anthropic` | `ollama`) rewrites the result into that wire dialect;
  `response` (`output` | `raw`) selects the envelope's payload field. Both are optional: unset, the
  result keeps the provider's own shape and the envelope carries both fields.
- `list-models` and `allowance` take a `connection` and nothing else — the connection must exist
  **on the caller's own account**, checked exactly as the completion path checks it.
- **There is no `project`, `tenant` or `scope` param.** The call is resolved and billed under the
  run's own `(tenant, subject, project)` — the workflow's own project — never a caller-supplied one.
  A run-time string naming a project would let one run spend, and read, another project's allowance;
  the run's own project is the only scope this node needs, and a host MUST NOT fall back to a
  default project when the run's scope is unavailable.
- The output of `complete` is the provider **envelope**:
  `{ provider, key, model, dialect, usage,
  meta }` plus `output` (the dialect-shaped result)
  and/or `raw` (the provider's own response), narrowed by `response`. It is deliberately **not**
  spread at the top level, so a provider response carrying its own `model` or `usage` field cannot
  collide with the envelope.

### Non-echo classification

`@w6w/model` **does not copy its parameters into the step output** — the output is the provider
envelope alone — so it is a **non-echo** app. It is therefore classified with the host's
`NON_ECHO_INTERNAL_APPS` and is **absent** from the engine's `SECRET_ECHO_APPS`
([Engine RFC](./engine.md)). The consequence is the point: because nothing of the step's `with`
reaches the stored run output, a **vault secret may be bound to `input`** (a per-run API key
interpolated into a prompt, say) without tripping the secret-echo refusal that `@w6w/data`,
`@w6w/template` and `@w6w/trigger` are subject to. Provider credentials themselves never appear in
`with` at all: they live on the connection, host-side.

### Spoke refusal

A model call needs the host's provider credentials, egress guard and budget ledger — none of which a
**spoke** holds. So `@w6w/model` is a **host-only** node:

- A host MUST classify the id in `HOST_INTERNAL_APPS` and refuse it on a spoke. With no provider
  binding available, a `@w6w/model` step executed on a spoke **fails the step** with an error whose
  message starts `model_unavailable:` — never a success carrying an empty or `null` output, and
  never a silent fallback to another project or another connection.
- A workflow containing a `@w6w/model` step is **not spoke-eligible**: the host's eligibility report
  names the reason `model_step`, so the workflow is not shipped to a spoke in the first place and
  the refusal above is the defence in depth, not the normal path.

### Open/closed seam

`@w6w/model` sits on the same open/closed boundary as `@w6w/call`, `@w6w/document` and `ctx.invoke`
(STRATEGY §5.1). The **contract** — the `@w6w/model` node kind and its reserved id constant — is
declared in the open `@w6w/workflow-types` and surfaced by `@w6w/ui`; the **implementation**
(connection resolution, egress guard, pricing, budget reservation and the `model_usage` ledger) is
provided by the **closed server host**. No capability implementation crosses the seam: the engine
holds only the reserved id and routes to the host, so the OSS engine stays host-free while the
private host owns how a model is actually called.

### Conformance (additive)

A host that implements `@w6w/model` MUST:

- Classify a node whose `uses.app === "@w6w/model"` as an **internal** kind, route it through the
  one invoke seam to the host's internal node processor, and accept no other execution path.
- Support exactly three actions — `complete`, `list-models`, `allowance` — and **reject any other**
  action under this id.
- For `complete`, require exactly one of `route` or `model` + `connection`, failing the step
  otherwise.
- Resolve `with` against the run scope first, then resolve the route, model and connection under the
  **run's own** `(tenant, subject, project)`, accepting no caller-supplied project, tenant or scope.
- Return the provider envelope on success, with `output`/`raw` narrowed by the `response` param.
- Classify the id as **non-echo** (`NON_ECHO_INTERNAL_APPS`, absent from `SECRET_ECHO_APPS`) and as
  **host-only** (`HOST_INTERNAL_APPS`), refusing it on a spoke with an error whose message starts
  `model_unavailable:`, and refusing to ship a workflow containing it to a spoke (`model_step`).

## Amendment — 2026-10-30: the `@w6w/store` host node (F-2)

> This section is **additive** to the node kinds, routing, and reserved-pseudo-app tables above; it
> introduces no breaking change and edits none of the following, which **stand unedited**,
> superseded in reading by this amendment — identified by link and location rather than reproduced:
>
> - the [Reserved internal pseudo-apps](#reserved-internal-pseudo-apps) table, which this amendment
>   extends with one more id;
> - the [Node kinds](#node-kinds) table's `internal` row, whose examples this amendment extends;
> - the paragraph under [Non-echo classification](#non-echo-classification) in the 2026-10-24
>   `@w6w/model` amendment, whose list of apps subject to the secret-echo refusal now also includes
>   `@w6w/store`.
>
> Like the [2026-10-24 `@w6w/model` amendment](#amendment--2026-10-24-the-w6wmodel-host-node-f-3),
> it has no companion amendment in [`invocation.md`](./invocation.md): the host performs the work.

`@w6w/store` is a new **internal host node**: an `@w6w/*` pseudo-app the platform executes itself to
read and write **persistent data stores** that outlive a run — key/value entries, documents and
table rows. Its params are ordinary expression-capable `with` values. Like `@w6w/control`,
`@w6w/script`, `@w6w/data`, `@w6w/trigger`, `@w6w/call`, `@w6w/document`, `@w6w/template` and
`@w6w/model`, it is a **host** node with host capabilities — **not** a sandboxed `packages/apps`
app. No registered app id may begin with `@w6w/`, so `@w6w/store` can never collide with a catalog
app.

### Kind & routing

`@w6w/store` slots into the existing tables as an **internal** kind that routes through the one
invoke seam — there is no parallel code path:

| Kind       | `uses.app`   | Executed by                 | Examples                         |
| ---------- | ------------ | --------------------------- | -------------------------------- |
| `internal` | `@w6w/store` | the **host's internal API** | read or write a persistent entry |

Routing is unchanged: `isInternalApp("@w6w/store")` is `true` (the reserved `@w6w/` prefix), so the
invoke seam dispatches it to the **host's internal node processor** rather than to the registry.

### Reserved internal pseudo-app

`store` = store NAME in the run's account+project (never an id, never another scope). Ignored if
present: `scope`, `account`, `project`, `tenant`, `subject`, `input`. Class: **secret-echo** (R-1) —
a step whose raw `with` reads a vault secret is refused before invoke.

| action      | type    | params                                                           | output                                                                                                            |
| ----------- | ------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `get`       | read    | `store` _, `key`_, `required` (boolean, default false)           | `{ found: true, key, value, version, expiresAt }` · miss: `{ found: false, key }`; miss + `required` ⇒ node error |
| `set`       | perform | `store` _, `key`_, `value`* (json), `ifVersion`, `ttlSeconds`    | `{ key, value, version, expiresAt }` (echoes `value`)                                                             |
| `delete`    | perform | `store` _, `key`_                                                | `{ key, deleted: boolean }`                                                                                       |
| `increment` | perform | `store` _, `key`_, `by` (number, default 1)                      | `{ key, value, version }`                                                                                         |
| `list`      | read    | `store`*, `prefix`, `cursor`, `limit` (≤200, default 50)         | `{ items: Entry[], nextCursor? }`                                                                                 |
| `query`     | read    | `store`*, `where` (json object), `order` (`col`/`-col`), `limit` | `{ items: Entry[] }`                                                                                              |
| `insert`    | perform | `store` _, `row`_ (json), `ttlSeconds`                           | `{ key, value, version }`                                                                                         |

A `*` marks a required param. `Entry` =
`{ key, value, version, sizeBytes, expiresAt, createdAt,
updatedAt }`. `query` and `insert` address
**table** stores; `increment` addresses a **kv** store whose value type is `number` or `integer`.
Node errors are `InternalNodeError` whose message starts with the store error code
(`data_store_not_found: …`).

### Scope, archive and expiry

- **Scope.** A store belongs to the run's own **account and project**, and is shared by every member
  and service account of that account — there is no per-subject or per-creator privacy. The host
  binds the scope; no param moves it, and a host MUST NOT fall back to a default project when the
  run's project is unavailable.
- **Archive.** Deleting a store archives it. Its name is free again, and an archived store is not
  found: a step naming it fails with `data_store_not_found:`. Because a step names a store by NAME,
  archiving a store and creating a new one under the same name rebinds the step to the new store.
  Deleting an **entry** (`delete`) is a real delete.
- **Expiry.** `ttlSeconds` sets an entry's expiry. An entry that has expired is absent to `get`,
  `list` and `query`, and a write to it restarts at version 1. Expired entries are reclaimed lazily
  on later writes; there is no background sweep.

### Echo classification

Unlike `@w6w/model`, `@w6w/store` **does copy its parameters into data a run can read back**: `set`
and `insert` persist their params where every account member can read them, and `get` returns them
into later step outputs. It is therefore a **secret-echo** app: it is listed in the engine's
`SECRET_ECHO_APPS` ([Engine RFC](./engine.md)) and is **absent** from the host's
`NON_ECHO_INTERNAL_APPS`. A step whose raw `with` reads a vault secret is refused before invoke
(code `param_invalid`, phase `resolution`), exactly as for `@w6w/data`, `@w6w/template` and
`@w6w/trigger`.

### Spoke refusal

A store needs the host's database, which a **spoke** does not hold. So `@w6w/store` is a
**host-only** node:

- A host MUST classify the id in `HOST_INTERNAL_APPS` and refuse it on a spoke: a `@w6w/store` step
  executed on a spoke **fails the step** — never a success carrying an empty or `null` output.
- A workflow containing a `@w6w/store` step is **not spoke-eligible**: the eligibility report names
  the reason `store_step`, so the refusal above is the defence in depth, not the normal path.

### Open/closed seam

`@w6w/store` sits on the same open/closed boundary as `@w6w/model`, `@w6w/document` and `ctx.invoke`
(STRATEGY §5.1). The **contract** — the `@w6w/store` node kind and its reserved id constant
`STORE_APP` — is declared in the open `@w6w/workflow-types`; the **implementation** (store
resolution, scope binding, limits and persistence) is provided by the **closed server host**. The
engine holds only the reserved id and routes to the host.

### Conformance (additive)

A host that implements `@w6w/store` MUST:

- Classify a node whose `uses.app === "@w6w/store"` as an **internal** kind, route it through the
  one invoke seam to the host's internal node processor, and accept no other execution path.
- Support exactly the seven actions `get`, `set`, `delete`, `increment`, `list`, `query`, `insert`,
  and **reject any other** action under this id.
- Resolve `store` by name within the **run's own account and project**, ignoring any caller-supplied
  `scope`, `account`, `project`, `tenant`, `subject` or `input`.
- Treat an archived store as not found (`data_store_not_found:`), and apply expiry as above.
- Classify the id as **secret-echo** (`SECRET_ECHO_APPS`, absent from `NON_ECHO_INTERNAL_APPS`) and
  as **host-only** (`HOST_INTERNAL_APPS`), failing the step on a spoke and refusing to ship a
  workflow containing it to a spoke (`store_step`).

## Amendment — 2026-10-30: app trigger nodes (B-1)

> **Governs where it disagrees.** This amendment supersedes three statements above, and where they
> disagree this amendment governs; nothing else in this document is edited.
>
> 1. Non-Goals, "App-declared triggers and subscription delivery — see `trigger.md`. This RFC adds
>    only **system** triggers (manual)." — an _app_ trigger is now also expressible as a node
>    (below). Subscription delivery itself stays in `trigger.md`.
> 2. "Triggers as nodes", "`Workflow.trigger` field and the trigger node are two views of the same
>    fact; the field is authoritative for _how a run is launched_ …, the node is its position in the
>    DAG." — for an **app** trigger node there is no `Workflow.trigger` field to be a second view:
>    the node IS the trigger, and a workflow may hold several.
> 3. "Only **manual** is defined here. `schedule` and `event` remain as in `trigger.md`;
>    app-declared triggers are out of scope." — app-declared triggers are in scope as nodes, per
>    this amendment.

### Grammar (D-5)

An **app trigger node** is an ordinary app-Action node with one additive marker:

```json
{
  "id": "updated",
  "uses": {
    "app": "eventbrite",
    "action": "event-updated",
    "connection": "conn_1",
    "trigger": true
  },
  "with": { "event_id": "123" }
}
```

- `uses.trigger: true` (absent means a plain app Action node). `uses.action` is the **trigger key**
  the app declares; `with` carries the trigger's params; `uses.connection` is the connection the
  trigger authenticates with. The `{ function }` arm has no such marker.
- `classifyNode` yields `"trigger"` for it (before the reserved-`@w6w/` arm), in addition to
  `@w6w/trigger`. `isTriggerNode` is true for `@w6w/trigger`, `@w6w/webhook`, `@w6w/scheduler` and
  any `uses.trigger: true` node.
- Executing it is a **pass-through of the fired event payload** (like `@w6w/webhook`); the host does
  not invoke the vendor action.
- **Multiple triggers.** A workflow may hold several trigger nodes of any of these grammars.
- The **poll interval is not part of the node in v1** (planner ruling P-1): the host's polling
  cadence is its own concern, not a param of the definition.

### Run start (D-6)

A fire starts the run at the trigger node that fired (`RunSeed.entry`). With `entry` set, only the
entry node and the nodes reachable from it via edges execute; every other root — trigger-class or
not — is recorded skipped, and so is every node reachable only from skipped roots; a join reachable
from the entry still runs. With `entry` absent, every root starts. See the
[Engine RFC amendment](./engine.md#amendment--2026-10-30-trigger-entry-run-start-b-1).

**Alternate entries (2026-11-01).** Any step with an entry port may be the target of edges from
several triggers or several upstream paths — two triggers into one step, or a second path joining
the first part-way. This qualifies [`ports.in`](#field-reference-stored): only `in: 0` (no entry
port) binds; `in > 1` is a rendering hint, and an authoring tool must add an inbound edge, never
replace one. Per run, such a step runs **once**, after its predecessors on the fired path settle;
predecessors skipped `not_on_path` neither block it nor run it again. Subscriptions for app trigger
nodes are derived from the saved definition on publish; see the
[Trigger RFC amendment](./trigger.md#amendment--2026-10-30-trigger-nodes-bind-subscriptions-b-1).

## Amendment — 2026-10-30: run data in `@w6w/script` — `input` bindings, literal `code`, `digest`

> **Additive.** Qualifies the [Reserved internal pseudo-apps](#reserved-internal-pseudo-apps)
> table's `@w6w/script` row and the [Workflow RFC](./workflow.md)'s root-anchored template strings
> ([amendment 2026-08-14](./workflow.md#amendment--2026-08-14-root-anchored-template-strings-in-with-values))
> and template-strings-as-authored-form
> ([amendment 2026-10-29](./workflow.md#amendment--2026-10-29-template-strings-are-the-authored-form))
> for exactly one `with` key. It adds no scope root and no marker form, and edits no sentence above.

**`code` is source text, never a template.** A host resolves no `{{ }}` marker, `$` marker or
`ExprValue` inside `@w6w/script`'s `code`: the string reaches the sandbox byte-identical, and the
step record carries it unchanged. Splicing a value into a program is string concatenation into
syntax: an object becomes its string form, and a quote in the data ends (or rewrites) the program.
Because `code` is not resolved, it is also not read for references: it adds no dependency, trips no
own-control refusal and names no vault secret to any oracle a host walks over a `with` block. The
rule is per app and per key; a `code` param of any other app resolves as before.

**Run data enters through `input`.** The optional `input` key is an ordinary `with` value, so its
markers resolve type-preserved under the existing rules: `"{{ nodes.fetch.output }}"` delivers the
upstream object itself, and an object of bindings —
`{ "order": "{{ nodes.fetch.output }}",
"region": "{{ var.region }}" }` — delivers an object of
typed values. The script reads it as `input` in both languages. An editor declares `input` as a
`json` param with the `whole` flag
([Param RFC, amendment 2026-10-30](./param.md#amendment--2026-10-30-hidden-and-whole-param-flags)).

**`digest(value, algorithm?)`.** Both v1 languages expose a `digest` function to step code. It
returns the lowercase hex digest of `value` under `algorithm` — `"sha256"` when omitted, else one of
`"sha1"`, `"sha256"`, `"sha384"`, `"sha512"`, case-insensitive, `-` ignored. A string is hashed as
its UTF-8 text and bytes as themselves; any other value is hashed as the UTF-8 of its JSON text with
object keys sorted and no insignificant whitespace. In JavaScript it returns a promise; in Python it
returns the string.

### Conformance (additive)

A host that implements `@w6w/script`·`run` MUST:

- pass `code` through every `with` resolution it performs — a workflow run, a sub-block, a
  single-node test, an ad-hoc invoke, a Function or Endpoint adapter pass — byte-identical.
  Testably: a step whose `code` is `return "{{ var.x }}";` returns the text `{{ var.x }}`;
- exclude `code` from every reference or secret-name walk over the step's `with` block;
- resolve `input` exactly as any other `with` value;
- give `digest` the same result for the same value in both languages. Testably: `digest("abc")` is
  `ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad`, and
  `digest({ "b": 1, "a": [true, null] })` equals `digest({ "a": [true, null], "b": 1 })` and the
  Python twin's result for the same dict;
- refuse an algorithm outside the four names, failing the step with a message naming it.

A host MAY expose further helpers; `digest` is the only one this amendment requires.

## Amendment — 2026-10-30: the `"typescript"` value of `@w6w/script`'s `language`

> **Additive.** Adds a third value to the `language` enum of the
> [2026-09-19 amendment](#amendment--2026-09-19-the-language-param-on-w6wscriptrun-f-1). It edits no
> sentence above; that amendment's Conformance bullets bind `"typescript"` as they bind every other
> value.

`language: "typescript"` runs `code` as JavaScript after its TypeScript syntax is erased. Type-only
syntax (annotations, interfaces, type aliases, generics, `as` casts) is removed, and emitting syntax
(`enum`, parameter properties) compiles to its JavaScript form. **Types are not checked**: a step
that a type checker would reject still runs, so the dialect is a way to write types, not a gate.
Everything else is the JavaScript path's: the same function-body contract, the same `input`,
`digest` and `fetch`, the same sandbox, timeout and failure shape. Every JavaScript body is a valid
TypeScript body.

### Conformance (additive)

A host that implements `language: "typescript"` MUST:

- erase types inside the same no-ambient-authority sandbox, never by downloading a compiler or
  shelling out;
- run the erased body exactly as a `"javascript"` step would run it;
- report a syntax error naming the line the author wrote, before running any of the code.

## Amendment — 2026-10-31: `vars`, `consts` and `state` in `@w6w/script`

> **Additive.** Extends the
> [2026-10-30 run-data amendment](#amendment--2026-10-30-run-data-in-w6wscript--input-bindings-literal-code-digest):
> `input` stays the bound contract; this adds three read-only names the code sees beside it. No
> `with` key, scope root or marker form is added.

Step code in every language reads, besides `input` and `digest`:

| Name     | Holds                                                                                     | Same value as                                                          |
| -------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `vars`   | the run's variables, by name                                                              | `{{ var.<name> }}`                                                     |
| `consts` | the account's constants, by name (always `account_id`)                                    | `{{ const.<name> }}`                                                   |
| `state`  | `{ nodes, trigger, foreach? }` — upstream step records, the trigger, a For each iteration | `{{ nodes.<id>.output }}`, `{{ trigger.event }}`, `{{ foreach.item }}` |

They are a snapshot taken when the step starts, resolved by the host and handed to the sandbox with
`input`; the sandbox has no path back to the host, a database or a vault for them. Writing to them
changes nothing outside the step (JavaScript and TypeScript receive them frozen). A script whose
code declares a name of its own (`const state = …`) shadows the global and still compiles. The
engine passes the snapshot on the step's invoke request (`InvokeStepRequest.script`); a host running
a script outside a run (a single-node test, an ad-hoc invoke, a Function adapter pass) builds it
from the same values its `{{ }}` resolution reads there.

**An empty Input means `input` is `state`.** When a `run` step's Input binding is empty (no
`with.input`, or an empty one), the code's `input` is the same `state` snapshot, so a script with no
binding still reads the upstream records and the trigger. A non-empty binding is unchanged: `input`
is exactly what it resolves to.

**Secrets never reach these names.** The snapshot is built from an allowlist of roots: `secrets`,
`documents`, a Function's `inputs`/`output` and credentials are never in it. A host MUST also keep
sealed secret envelopes out: a var or constant whose value holds one is omitted, and run state that
holds one fails the step with `sealed_secret_in_state` (phase `resolution`, not retried) before the
code runs. A script that needs a secret still receives it only through an explicit `input` binding.

### Conformance (additive)

A host that implements `@w6w/script`·`run` MUST give step code `vars`, `consts` and `state` as
above, in every language it offers, as empty objects (`state.nodes` empty) where no scope exists,
and MUST apply the sealed-envelope rule. Testably: a step whose code is `return consts.account_id;`
returns the account id, and a step run with a var whose value is a sealed envelope sees no such key.

## Amendment — 2026-10-31: `disabled` and editor-only `ui` on a node

Additive; existing definitions are unchanged.

- **`disabled?: boolean`** is engine semantics, stored in the definition: `true` means the node
  never executes in any run (published, triggered, manual or partial). It is recorded `skipped` and
  its outgoing edges are skipped, so what depends only on it does not run (Engine RFC, 2026-10-31).
  Absent or `false` runs as before. An editor writes the key only when it is `true`.
- **`ui?: { paused?: boolean }`** is authoring presentation, like `position`: the engine never reads
  it. `paused` marks where the editor's ▶ "run from here" stops; the editor sends paused ids as
  `RunSeed.startFrom.stopAt`. A published or triggered run ignores it.

## Amendment — 2026-11-01: Race joins the first arriving path

`@w6w/race` · `race` is a flow-control node with many incoming connections and one outgoing
connection. It has no configuration fields. The first **live** incoming edge claims it; skipped,
disabled and inactive trigger paths do not count. It runs once per workflow execution and passes the
winning source's output through unchanged as its own output. Its recorded input names that source
(`{ source: "node_id" }`). With no incoming path it fails with `race_no_arrival`.

The common tail starts without waiting for the remaining inputs. Later arrivals cannot run Race or
that tail again. Other paths continue under the workflow's existing scheduling, cancellation and
error policies; Race does not cancel them or suppress their failures. It does not deduplicate
separate workflow runs. An ordinary join still waits for all its incoming paths to settle.

The engine claims and checkpoints the winning source before completing Race, so resuming an
interrupted run preserves it. A completed Race is reused on resume. Explicit replay retains the
usual rule: replaying an ancestor reruns its descendants. In a For each body, the claim belongs to
one iteration and resets for the next; the winning tail runs before the remaining body paths.

Race uses the shared control-node canvas card, a multiple-input handle and one output handle. It
appears under Controls. Its editor explains the behavior; a standalone action Test is not offered
because arrival selection requires the workflow graph. The host validates the action via the normal
internal invocation seam, while the engine owns arrival selection and forwarding.

## Amendment — 2026-11-01: `run` and `state` in `@w6w/script`

> **Additive.** Refines the
> [2026-10-31 amendment](#amendment--2026-10-31-vars-consts-and-state-in-w6wscript) for the run
> state tree of the
> [Workflow RFC amendment of this date](./workflow.md#amendment--2026-11-01-the-run-state-tree-workflowinitialstate-nodestate).
> The name `state` there held `{ nodes, trigger, foreach? }`; that object keeps its contents under a
> new name, and `state` now holds the tree. No sentence of that amendment is edited. Where this
> section and it disagree, this one governs, namely its `state` row and its empty-Input sentence.

Step code in every language reads these names, besides `input` and `digest`:

| Name    | Holds                                                                                                                     | Same value as                                                          |
| ------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `run`   | `{ nodes, trigger, foreach? }`: upstream step records, the trigger, a For each iteration (the object `state` held before) | `{{ nodes.<id>.output }}`, `{{ trigger.event }}`, `{{ foreach.item }}` |
| `state` | the run state tree                                                                                                        | `{{ state.<path> }}`                                                   |
| `vars`  | the same tree view as `state`                                                                                             | `{{ var.<name> }}`                                                     |

- **For each nests.** A For each may sit in another For each's body. `foreach.item` and
  `foreach.index` always name the INNERMOST loop; `foreach.loops.<foreachStepId>.item` and `.index`
  name every enclosing loop's current item and index, the innermost included (so
  `{{ foreach.loops.outer.item }}` reads the outer item from the inner body). A single loop's body
  gains the `loops` key additively; no other root is added. A body step's recorded inputs are its
  resolved params, so a step that does not read `foreach.loops` records exactly what it did before.

- **`state` and `vars` are one view.** They are the same object, a snapshot of the run state tree as
  the step reads it (its ancestors' writes folded over the seed), taken when the step starts and
  frozen for JavaScript and TypeScript. Writing to them changes nothing outside the step; a step
  writes to the tree only through its own `Node.state`.
- **A deprecated read alias for one release.** `state.nodes`, `state.trigger` and `state.foreach`
  read `run.nodes`, `run.trigger` and `run.foreach`, **only where the tree has no own key of that
  name** (the tree wins). The alias is deprecated: new code reads `run.*`, and editors do not offer
  the alias. A static write to a top-level `nodes`, `trigger` or `foreach` key draws a plan-time
  warning because of it.
- **An empty Input means `input` is `run`.** When a `run` step's Input binding is empty, the code's
  `input` is the same `run` snapshot, so a script with no binding still reads the upstream records
  and the trigger. This supersedes the 2026-10-31 amendment's sentence "An empty Input means `input`
  is `state`", which the earlier text keeps for the object it then called `state`. A non-empty
  binding is unchanged.
- **Sealed envelopes.** A sealed secret envelope anywhere in `run` refuses the step with
  `sealed_secret_in_state` (phase `resolution`, not retried) before the code runs. The tree holds
  none (the engine writes `__stored__` in its place), but a tree a host seeded from elsewhere might:
  in the tree exposed as `vars`/`state`, sealed keys are **dropped**, not refused. That preserves
  the 2026-10-31 conformance line that a step run with a var whose value is a sealed envelope sees
  no such key.

### Conformance (additive)

A host that implements `@w6w/script`·`run` MUST give step code `run`, `state` and `vars` as above,
in every language it offers, as empty objects where no scope exists. Testably: a step whose code is
`return run.nodes.a.output;` returns step `a`'s output; a step with an empty Input and the code
`return input.trigger;` returns the trigger; `return state.nodes` returns `run.nodes` when the tree
has no `nodes` key and the tree's own value when it has one; a step run with a var whose value is a
sealed envelope sees no such key in `vars` or `state`, while a sealed envelope inside `run` fails
the step with `sealed_secret_in_state`.

## Amendment — 2026-11-02: Data / Update object

`@w6w/data` action `update` accepts `object` (required JSON object) and `vars` (an object of changes
or the same typed key/value rows as Data / Set). It returns a copy of the starting object with the
specified fields added or replaced; the original object is unchanged. Row values are resolved before
execution, as with Set.

Field names may be dot paths, such as `address.city`. Missing or null intermediate objects are
created. Traversing a scalar or array, an empty path segment, or `__proto__`, `prototype` or
`constructor` is an error. Set an array as a whole field to replace it. Values including `null`,
`false` and zero are preserved. Unmentioned fields remain intact.

The updated object is the step output. Unlike Set's legacy default, Update does not automatically
write to the state root; the existing **Write to state** setting can store it at a chosen state key.

## Amendment — 2026-11-10: the `@w6w/csv` and `@w6w/files` host nodes

> This section is **additive** to the node kinds, routing, and reserved-pseudo-app tables above; it
> introduces no breaking change and edits none of the following, which **stand unedited**,
> superseded in reading by this amendment — identified by link and location rather than reproduced:
>
> - the [Reserved internal pseudo-apps](#reserved-internal-pseudo-apps) table, which this amendment
>   extends with two more ids;
> - the [Node kinds](#node-kinds) table's `internal` row, whose examples this amendment extends;
> - the paragraph under [Non-echo classification](#non-echo-classification) in the 2026-10-24
>   `@w6w/model` amendment, whose list of apps subject to the secret-echo refusal now also includes
>   `@w6w/csv` and `@w6w/files`.
>
> Like the [2026-10-30 `@w6w/store` amendment](#amendment--2026-10-30-the-w6wstore-host-node-f-2),
> it has no companion amendment in [`invocation.md`](./invocation.md): the host performs the work.

`@w6w/csv` and `@w6w/files` are two new **internal host nodes**: `@w6w/*` pseudo-apps the platform
executes itself. `@w6w/csv` builds, edits, writes and reads CSV tables inside a run. `@w6w/files`
saves a file from a run into the run's project. Their params are ordinary expression-capable `with`
values. Like `@w6w/store`, each is a **host** node — **not** a sandboxed `packages/apps` app. No
registered app id may begin with `@w6w/`, so neither can collide with a catalog app.

### Kind & routing

Both slot into the existing tables as an **internal** kind that routes through the one invoke seam —
there is no parallel code path:

| Kind       | `uses.app`   | Executed by                 | Examples                            |
| ---------- | ------------ | --------------------------- | ----------------------------------- |
| `internal` | `@w6w/csv`   | the **host's internal API** | build a table from JSON · parse CSV |
| `internal` | `@w6w/files` | the **host's internal API** | save a file into the project        |

Routing is unchanged: `isInternalApp("@w6w/csv")` and `isInternalApp("@w6w/files")` are `true` (the
reserved `@w6w/` prefix), so the invoke seam dispatches each to the **host's internal node
processor** rather than to the registry.

### Reserved internal pseudo-apps

A **table** is `{ columns: string[], rows: Record<string, string | number | boolean | null>[] }`; a
cell is a string, a number, a boolean or `null`.

`@w6w/csv` — a pure computation: no connection, no I/O except reading a `file` input and creating a
`file` output through the run's file port.

| action        | type    | params                                                                                                          | output            |
| ------------- | ------- | --------------------------------------------------------------------------------------------------------------- | ----------------- |
| `from-json`   | perform | `items`* (json list of objects), `csv` (table to append to), `columns` (json list)                              | a table           |
| `create`      | perform | `columns` (json list), `rows` (json list of objects)                                                            | a table           |
| `add-rows`    | perform | `csv`* (table), `rows`* (json list of objects)                                                                  | a table           |
| `remove-rows` | perform | `csv`* (table), exactly one of `indexes` (json list of integers) or `where` (json object)                       | a table           |
| `to-text`     | perform | `csv`* (table), `delimiter` (one of `,` `;` `\|` or tab), `header`, `bom`, `escapeFormulas`, `file`, `filename` | `{ text, file? }` |
| `parse`       | perform | exactly one of `text` or `file`, `delimiter`, `header`, `inferTypes`                                            | a table           |

`@w6w/files` — one action.

| action | type    | params                                                                                | output                                                   |
| ------ | ------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `save` | perform | `path`*, exactly one of `text`, `csv` (a table) or `file` (a run file), `contentType` | `{ fileId, versionId, path, size, sha256, contentType }` |

A `*` marks a required param. `to-text` quotes a string that would otherwise read back as a number,
a boolean or an empty cell, so `parse` of `to-text` returns the same table. A table is capped at
50,000 rows, 100 columns and 5 MiB of CSV text; over a cap the step fails with `csv_too_large`.
`save` writes `csv` with the default `,` delimiter and a header row, and writes cells exactly (no
formula escaping). `fileId` is the asset id, stable across versions; saving to an existing path
(compared case-folded and NFC-normalised) adds a new version to the same `fileId`. Node errors of
`@w6w/csv` carry the codes `csv_too_large`, `csv_invalid` and `csv_file_unavailable` with phase
`resolution`. Node errors of `@w6w/files` carry one of the fixed messages `quota exceeded`,
`storage unavailable`, `path invalid`, `content too large`, `content invalid`,
`file not found or expired`, or `exactly one of text, csv or file is required`; they never carry a
storage error's own text, and `storage unavailable` alone is retryable.

### Scope

`@w6w/csv` has no scope: its table is a value in the run.

`@w6w/files` writes to the run's own **account and project**, bound by the host. Ignored if present
in `with`: `scope`, `account`, `project`, `tenant`, `subject`, `assetId`, `visibility`, `purpose`,
`idempotencyKey`. A host MUST NOT fall back to a default project when the run's project is
unavailable, and MUST refuse the step as `storage unavailable` when it has no storage to write to. A
saved file is visible to the whole project, and any run in the project may add a version to it.

### Echo classification

Both nodes **copy their parameters into data a run can read back**: `@w6w/csv` outputs the table it
was given or built, and `@w6w/files` persists its content where every project member can download
it. Each is therefore a **secret-echo** app: listed in the engine's `SECRET_ECHO_APPS`
([Engine RFC](./engine.md)) and **absent** from the host's `NON_ECHO_INTERNAL_APPS`. A step whose
raw `with` reads a vault secret is refused before invoke (code `param_invalid`, phase `resolution`),
exactly as for `@w6w/store`.

### Spoke rule

`@w6w/files` needs the host's storage, which a **spoke** does not hold. It is a **host-only** node:

- A host MUST classify the id in `HOST_INTERNAL_APPS` and refuse it on a spoke: a `@w6w/files` step
  executed on a spoke **fails the step** — never a success carrying an empty or `null` output.
- A workflow containing a `@w6w/files` step is **not spoke-eligible**: the eligibility report names
  the reason `files_step`.

`@w6w/csv` is pure and stays **spoke-eligible**; its `file` input and output go through the run's
file port, which a spoke supplies.

### Conformance (additive)

A host that implements `@w6w/csv` and `@w6w/files` MUST:

- Classify a node whose `uses.app` is `@w6w/csv` or `@w6w/files` as an **internal** kind and route
  it through the one invoke seam to the host's internal node processor, with no other execution
  path.
- Support exactly the six `@w6w/csv` actions `from-json`, `create`, `add-rows`, `remove-rows`,
  `to-text`, `parse` and the one `@w6w/files` action `save`, and **reject any other** action under
  either id.
- Bind `@w6w/files` to the run's own account and project, ignoring the params listed under Scope.
- Classify both ids as **secret-echo** (`SECRET_ECHO_APPS`, absent from `NON_ECHO_INTERNAL_APPS`)
  and `@w6w/files` as **host-only** (`HOST_INTERNAL_APPS`), failing its step on a spoke and refusing
  to ship a workflow containing it to a spoke (`files_step`).

## Amendment — 2026-11-21: the `@w6w/form` trigger

> This section is **additive** to the node kinds, routing, and reserved-pseudo-app tables above; it
> introduces no breaking change and edits none of the following, which **stand unedited**,
> superseded in reading by this amendment — identified by link and location rather than reproduced:
>
> - the [Reserved internal pseudo-apps](#reserved-internal-pseudo-apps) table, which this amendment
>   extends with one more id;
> - the [Node kinds](#node-kinds) table's `trigger` row, whose built-in examples (`@w6w/webhook`,
>   `@w6w/scheduler`) this amendment extends;
> - the paragraph under [Non-echo classification](#non-echo-classification) in the 2026-10-24
>   `@w6w/model` amendment, whose list of apps subject to the secret-echo refusal now also includes
>   `@w6w/form`.

`@w6w/form` is a new **built-in trigger**: a reserved `@w6w/*` pseudo-app whose one trigger,
`submission`, publishes a hosted form at a URL of its own. Each accepted submission starts a run at
the form node. The host owns the page, the submission route, validation and dispatch; the
`packages/internal-apps` manifest declares the trigger's params and output, and its `execute` path
is never reached. No registered app id may begin with `@w6w/`, so it cannot collide with a catalog
app.

### Kind & routing

| Kind      | `uses.app`  | `uses.action` | Executed by                                             |
| --------- | ----------- | ------------- | ------------------------------------------------------- |
| `trigger` | `@w6w/form` | `submission`  | the **host's form route**, then the internal entry node |

`isTriggerNode` is `true` for a `@w6w/form` node: it is a graph entry (`ports.in = 0`), and the
engine never schedules it from an upstream edge. At run time the entry node is a **passthrough**,
exactly like `@w6w/webhook`'s: it emits the event the form route built as its `output`.

### The form definition

The node's `with.form` is a **form definition**, version 1 — one JSON value the editor authors and
the host renders and validates from:

```ts
interface FormDefinition {
  version?: 1;
  title: string;
  description?: string;
  fields: FormField[]; // at most 200
  submitLabel?: string;
  completion?: {
    type?: "message" | "redirect";
    title?: string;
    message?: string;
    redirectUrl?: string;
    allowAnother?: boolean;
  };
  settings?: {
    allowPrefill?: boolean;
    showProgress?: boolean;
    theme?: "auto" | "light" | "dark";
    accentColor?: string;
    customCss?: string;
    hideBranding?: boolean;
    closed?: boolean;
    closedMessage?: string;
  };
}
```

A field has a stable `id` (editor-only, never in the output), a `type`, and — for an input type — a
`name` matching `^[A-Za-z_][A-Za-z0-9_]{0,63}$`, unique in the form, under which its answer is
recorded. The twenty types are: input `text` `textarea` `email` `number` `phone` `url` `password`
`date` `time` `datetime` `select` `radio` `checkboxes` `checkbox` `rating` `file` `hidden`, and
layout `heading` `paragraph` `pageBreak` (no `name`, no answer; `pageBreak` splits pages). A field
MAY carry `showIf: { field, op, value? }` naming an **earlier** field, with `op` one of `equals`
`notEquals` `contains` `notContains` `isEmpty` `isNotEmpty` `greaterThan` `lessThan`; a field whose
condition does not hold is neither required nor recorded. The canonical declaration, with every
per-type key, is `packages/internal-apps/apps/form/schema.ts`.

### The subscription and the URL

The form's URL is a `@w6w/form` · `submission` trigger subscription on the workflow,
connection-less, whose `params` name the node: `{ node: "<node id>" }`. The host serves it at
`/forms/<subscription id>`:

- `GET` renders the form, read from the workflow's **live** definition (the named node, else the
  workflow's only `@w6w/form` node) on every request — there is no copy of the form on the
  subscription to drift. Query parameters pre-fill fields when `settings.allowPrefill` is not
  `false`.
- `POST` (multipart or urlencoded) is a submission.

The subscription id is the bearer secret; `auth: "basic"` adds an HTTP Basic challenge on both
methods. Because the binding is the `params.node` value rather than a `nodeId`, publishing the
workflow does not reconcile the subscription away.

### Submission

A host MUST validate every submission **server-side** against the definition — required, type,
length, pattern, bounds, choices, file type, size and count, and conditions — whatever the browser
sent, and answer a failing one with the per-field errors and **no run**. Uploaded files are stored
as run files in the run's own scope (at most 10 MiB each, 50 MiB per submission). An accepted
submission enqueues a run at the form node with this event:

| Field         | Value                                                                                                                                                                                 |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `data`        | answers by `name`, typed: numbers for `number`/`rating`, a boolean for `checkbox`, a string list for `checkboxes` and multi `select`, a `FileRef` (a list when `multiple`) for `file` |
| `submittedAt` | ISO 8601                                                                                                                                                                              |
| `mode`        | `"production"`, or `"test"` while an editor is listening on the subscription                                                                                                          |
| `formTitle`   | the definition's `title`                                                                                                                                                              |
| `meta`        | `{ subscriptionId, runId, userAgent?, referrer?, language?, query? }`                                                                                                                 |

`responseMode` selects when the submitter is answered: `onSubmit` (on acceptance), `lastNode` (when
the run ends, bounded by the host), or `responseNode` (by a `@w6w/respond` step, as for a webhook).

**Test mode.** While an editor holds a listen session on the subscription, a submission is captured
into that session with `mode: "test"` and its run is enqueued **even when the workflow is not
published**; otherwise an unpublished workflow refuses the submission as a webhook would.

### Secret echo

`@w6w/form` is a **secret-echo** app: it is listed in the engine's `SECRET_ECHO_APPS` and **absent**
from the host's `NON_ECHO_INTERNAL_APPS`, so a step whose raw `with` reads a vault secret is refused
before invoke. The Basic-auth password is a `secret`-typed param resolved by the form route only.

### Conformance (additive)

A host that implements `@w6w/form` MUST:

- Treat a `@w6w/form` node as a trigger (`isTriggerNode`), support exactly the one trigger key
  `submission`, and emit the route-built event unchanged from its entry node.
- Serve the form from the workflow's live definition, keyed by the subscription's `params.node`.
- Validate every submission server-side against the definition and start no run for a failing one.
- Run a test-mode submission (an open listen session) on an unpublished workflow, and no other.
- Classify the id as **secret-echo** and as host-internal (`HOST_INTERNAL_APPS`).

## Amendment — 2026-11-25: `@w6w/datetime`, `@w6w/crypto`, `@w6w/list`; stop with error, HTTP pagination, store `update`

> This section is **additive** to the node kinds, routing, and reserved-pseudo-app tables above; it
> introduces no breaking change for an existing workflow. It edits none of the following, which
> **stand unedited**, superseded in reading by this amendment:
>
> - the [Reserved internal pseudo-apps](#reserved-internal-pseudo-apps) table, which this amendment
>   extends with three more ids;
> - the `@w6w/store` conformance bullet "Support exactly the seven actions …" in the
>   [2026-10-30 `@w6w/store` amendment](#amendment--2026-10-30-the-w6wstore-host-node-f-2), which
>   now reads **eight**, adding `update`;
> - the `@w6w/stop` decision `{ stopped }`, which now also has a failing outcome.
>
> It has no companion amendment in [`invocation.md`](./invocation.md): the host performs the work.

### New internal host nodes

All three are **pure** computations: no connection, no I/O, no scope. They route through the one
invoke seam to the host's internal node processor (`isInternalApp` is `true` for the reserved
prefix) and stay **spoke-eligible**.

| Id              | Actions                                                                          | Class           |
| --------------- | -------------------------------------------------------------------------------- | --------------- |
| `@w6w/datetime` | `now` `format` `parse` `add` `subtract` `difference` `extract` `round` `convert` | **secret-echo** |
| `@w6w/crypto`   | `hash` `hmac` `verify-hmac` `uuid` `random`                                      | **non-echo**    |
| `@w6w/list`     | `filter` `sort` `limit` `pluck` `unique` `chunk` `join` `summarize`              | **secret-echo** |

`@w6w/datetime` reads an ISO 8601 string or an epoch (`|n| < 1e11` is seconds, otherwise
milliseconds) and an IANA `timezone` (default `UTC`). An action that yields a moment outputs
`{ iso, epochMs, timezone, offset }`, `iso` carrying the zone's offset; `format` adds `formatted`,
`extract` adds `part` and `value`, and `difference` outputs `{ value, unit, start, end, timezone }`
(calendar-aware for years, quarters and months; elapsed time below).

`@w6w/crypto` outputs only digests, flags and freshly generated values — never a param, nor anything
derived from `key` — and its error messages are fixed strings. That is what makes it **non-echo**:
an `hmac`/`verify-hmac` `key` may read a vault secret. `verify-hmac` compares in constant time.

`@w6w/list` takes the array to operate on as a param (`items`; `left` and `right` for `join`) and
outputs an object (`{ items }`, `{ values }`, `{ chunks, count }` or `{ groups }`). A field is a dot
path into an item; an empty field is the item itself; a `__proto__`, `prototype` or `constructor`
segment is refused.

Every refusal by these nodes is deterministic: `phase: "resolution"`, never retried.

### `@w6w/stop` — stop with error

`@w6w/stop` gains `outcome` (`success`, the default and the existing behaviour, or `error`) and
`message`. When the condition holds and `outcome` is `error`, the step **fails** with code
`stopped_with_error`, phase `resolution`, non-retryable, and `message` as the error message (default
`Stopped by workflow`); `onError`, error edges and the workflow error reroute apply as to any failed
step. Any other `outcome` is `param_invalid`.

`@w6w/stop` stays **non-echo**, but it copies `message` into the step error, which is persisted with
the run. The engine's `SECRET_ECHO_PARAMS` (`{ "@w6w/stop": ["message"] }`) names such a param: a
step whose raw `with` reads a vault secret **at that key** is refused before the invoke
(`param_invalid`), as is an invoke whose params carry one there (a named ref to be resolved, or an
inline sealed envelope). Every other key — notably `condition` — may still read a secret.

### `@w6w/http` — pagination

`@w6w/http` accepts `HEAD` and `OPTIONS`, and an optional `pagination`: `off` (default; output
unchanged), `next_url` (`nextUrlPath` in the body), `link_header` (RFC 8288 `rel="next"`), `page`
(`pageParam` from `pageStart`), `offset` (`offsetParam`, advanced by the items received; optional
`limitParam`/`limitValue`) or `cursor` (`cursorParam` from `cursorPath`). Items are read at
`itemsPath` (empty: the body itself). With pagination on, the output is
`{ status, statusText, ok, headers, body, pages, items }`, the first five from the last response.

A host MUST: never follow a next URL on another **origin** than the first request (the request
headers may carry credentials); reuse the method, headers and body for every page; bound all pages
by the step's one timeout; stop at no next page, an empty page, a non-2xx response (returning what
was collected) or `maxPages` (default 10, at most 100); and refuse `responseType: "file"` with
pagination.

### `@w6w/store` — `update`

| action   | type    | params                                                  | output                               |
| -------- | ------- | ------------------------------------------------------- | ------------------------------------ |
| `update` | perform | `store` _, `key`_, `fields`* (json object), `ifVersion` | `{ key, value, version, expiresAt }` |

`update` reads the entry, shallow-merges `fields` into its object value and writes it under
`ifVersion` (the caller's, else the version it read), so a concurrent write fails `version_conflict`
rather than being lost. A missing key fails `entry_not_found`; a non-object value fails
`param_invalid`. A table store validates the merged row as for `set`. The entry keeps its remaining
time to live.

### Conformance (additive)

A host that implements these nodes MUST classify `@w6w/datetime`, `@w6w/crypto` and `@w6w/list` as
host-internal (`HOST_INTERNAL_APPS`): `@w6w/datetime` and `@w6w/list` in `SECRET_ECHO_APPS`,
`@w6w/crypto` in `NON_ECHO_INTERNAL_APPS`; and refuse a vault secret at a `SECRET_ECHO_PARAMS` key
at every place it refuses one on a `SECRET_ECHO_APPS` node.

## Amendment — 2026-11-25: conditional loops in `@w6w/control`

> **Additive.** Companion to
> [Engine RFC — Amendment — 2026-11-25: conditional loops](./engine.md#amendment--2026-11-25-conditional-loops--w6wcontrol--while-and-paginate).
> It edits none of the following, which **stand unedited**, superseded in reading by this amendment:
>
> - the `control` row of the [Node kinds](#node-kinds) table (`if` · `foreach` · `parallel` ·
>   `wait`) and the `@w6w/control` row of the
>   [Reserved internal pseudo-apps](#reserved-internal-pseudo-apps) table (`if`, `foreach`,
>   `parallel`, `wait`) — `@w6w/control` also has `while`, `while-end`, `paginate` and
>   `paginate-end` (as it already has `aggregate` and `merge`);
> - the `run` row of the
>   [2026-11-01 `@w6w/script` amendment](#amendment--2026-11-01-run-and-state-in-w6wscript)
>   (`{ nodes, trigger, foreach? }`) — it reads `{ nodes, trigger, foreach?, loop? }`, `run.loop`
>   holding the same value as `{{ loop }}` inside a While or Paginate body.

| Action         | Title     | Input (`with`)                                         | Output (decision)                                  |
| -------------- | --------- | ------------------------------------------------------ | -------------------------------------------------- |
| `while`        | Repeat    | `maxIterations`, `onMax`, `body`                       | `{ iterations, reachedMax, last }`                 |
| `while-end`    | Repeat?   | `continue`                                             | `{ continue }`                                     |
| `paginate`     | Paginate  | `start`, `increment`, `maxIterations`, `onMax`, `body` | `{ pages, reachedMax, items, continuation, meta }` |
| `paginate-end` | Next page | `hasMore`, `continuation`, `meta`, `items`             | `{ hasMore, continuation, meta, items }`           |

Like every control, each routes through the one invoke seam: the host computes the decision
(`controlDecision`) and the engine keeps the traversal (running the body, feeding the closer's
decision into the next pass). An opener's output is the loop's result, read downstream through its
Done port; a closer's output is its decision. The closer is a node of its own kind (`control`), not
an edge, so the workflow graph stays a DAG.

A single-node Test of a body step may carry the pass it is tested in as its start state's `loop`
(`index`, `iteration`, `page`, `continuation`, `meta`, `previous`, `loops`), as it may carry
`foreach`; the host treats it as data only.

## Amendment — 2026-12-01: `@w6w/document` · `save` and `@w6w/files` · `read`

> **Additive.** It edits none of the following, which **stand unedited**, superseded in reading by
> this amendment:
>
> - the
>   [2026-08-11 `@w6w/document` amendment](#amendment--2026-08-11-the-w6wdocument-host-node-f-3):
>   its sentence "`@w6w/document` is **read-only in v1**", its reserved-pseudo-app row (`get` only),
>   and its last conformance bullet (reject any action other than `get`; MUST NOT add `set` or
>   `upsert`). `@w6w/document` now has `get` and `save`, and a host rejects any other action;
> - the
>   [2026-11-10 `@w6w/csv` and `@w6w/files` amendment](#amendment--2026-11-10-the-w6wcsv-and-w6wfiles-host-nodes):
>   "`@w6w/files` — one action" and its conformance bullet naming `save` as the one `@w6w/files`
>   action. `@w6w/files` now has `save` and `read`;
> - the paragraph under [Non-echo classification](#non-echo-classification) in the 2026-10-24
>   `@w6w/model` amendment, whose list of apps subject to the secret-echo refusal now also includes
>   `@w6w/document`.
>
> Like the 2026-11-10 amendment, it has no companion amendment in
> [`invocation.md`](./invocation.md): the host performs the work.

A workflow could read a document and save a file, but not the reverse: it could not write a document
back, and it could not load a file it had saved. This amendment adds the two missing directions.

### Reserved internal pseudo-apps

| Id              | Action | Title | Input (`with`)                 | Output                                                                 |
| --------------- | ------ | ----- | ------------------------------ | ---------------------------------------------------------------------- |
| `@w6w/document` | `save` | Save  | `key`\*, `content`\*, `format` | `{ key, format, content, created }`                                    |
| `@w6w/files`    | `read` | Load  | `path`\*                       | `{ fileId, versionId, path, size, sha256, contentType, text?, file? }` |

A `*` marks a required param.

**`@w6w/document` · `save`** writes one document, by key, in the run's own
`(tenant, subject, project)`. A key with no document creates a private one (`created: true`); a key
the run's subject already holds is overwritten in place (`created: false`). `content` is stored
verbatim when it is a string and as JSON otherwise; a value JSON cannot represent fails
`invalid_content`. `format` is one of `json`, `yaml`, `markdown`, `html`, `text`; when absent, an
existing document keeps its format, and a new one is `text` for string content and `json` otherwise.
The output is `get`'s envelope with `created` added, so a downstream step reads the saved content
exactly as it would after a `get`. The key follows the document key rules (at most 128 characters,
not blank) and the stored content is capped at 1 MiB (`content_too_large`).

A key held **only by a tenant-shared document** (one synced from the project's repository) is
refused `document_read_only`, and nothing is written. A run never overwrites a synced document, and
creating a private one under the same key would silently shadow it for that subject, because a
private document wins a key collision on read. Two first saves of one key that race both succeed:
the loser updates the winner's row.

**`@w6w/files` · `read`** loads the **latest** version of the saved file at `path`, in the run's own
account and project; the path is compared exactly as `save` compares it (case-folded,
NFC-normalised). The output carries the version's metadata, plus `text` when the content decodes as
UTF-8, and `file`, a run file holding the bytes, when the host has run file storage. Content over
the run file size limit is refused `content_too_large` rather than returned without its file. A path
with no saved file fails `file_not_found`, with the message `file not found: "<path>"`. Its other
errors are the fixed messages of `save`.

### Scope

Neither action has a scope param. Ignored if present in `with`: `scope`, `account`, `project`,
`tenant`, `subject`, `shared`, and for `read` also `fileId` and `versionId`. A file is addressed by
its path alone, and a document by its key alone.

### Echo classification

`@w6w/document` is now a **secret-echo** app. What `save` writes is stored and readable by every
member of the project, and its output echoes the content into the run. It moves into the engine's
`SECRET_ECHO_APPS` and out of the host's `NON_ECHO_INTERNAL_APPS`, so a `get` step whose raw `with`
reads a vault secret is refused as well. `@w6w/files` was already secret-echo.

### Spoke rule

Both actions need host storage. A workflow with either step is not spoke-eligible, under the
existing reasons `document_step` and `files_step`.

### Conformance (additive)

A host that implements these actions MUST:

- Accept exactly `get` and `save` under `@w6w/document`, and exactly `save` and `read` under
  `@w6w/files`, and reject any other action.
- Bind both to the run's own scope and project, ignoring the params listed under Scope.
- Refuse a `@w6w/document` · `save` whose key is held only by a tenant-shared document, writing
  nothing, and never create a private document that shadows it.
- Fail a `@w6w/files` · `read` with no saved file at the path, with a message that contains the
  path.
- Classify `@w6w/document` as secret-echo (`SECRET_ECHO_APPS`, absent from
  `NON_ECHO_INTERNAL_APPS`).

## Amendment — 2026-12-04: a `@w6w/form` reached mid-run waits for its answer

> Additive to the [2026-11-21 `@w6w/form` amendment](#amendment--2026-11-21-the-w6wform-trigger),
> which stands unedited for a form that STARTS a run. The engine side is the
> [`awaitEvent` amendment in `engine.md`](./engine.md#amendment--2026-12-04-a-trigger-node-reached-mid-run--contextawaitevent).

A `@w6w/form` wired after other steps ("which of these events?") is a question the run asks
half-way. Before this amendment it ran as a pass-through, so the steps after it read an empty
answer. A host that stores runs now **parks the run at the form** until someone answers:

1. **The run pauses.** At the form node the host opens a private link for this (run, step) and
   answers `awaitEvent` with `suspend`. The run is `queued` and nothing after the form runs.
2. **The form is the one the run resolved.** Its `{{ }}` already read the run's own data, so
   `optionsFrom` / `suggestionsFrom` choices come from the earlier steps' outputs. The host stores
   that resolved form, serves it at the link, and validates the answer against it. An answer is
   checked against exactly what this run offered.
3. **Answering continues the run.** A valid submission is stored once (a second one is refused), and
   the run resumes. The form node's output is the answer, in the same shape as a form trigger's
   event: `{ data, submittedAt, mode: "production", formTitle, meta }`, where `meta` carries
   `{ runId, stepId, userAgent?, referrer?, language? }`. Uploaded files are stored as files of the
   waiting run.
4. **The link closes with the run.** It refuses once answered, or when the run is no longer waiting
   (canceled, failed).

A host with no stored run (an ad-hoc run, a spoke, a single node's Test) keeps the pass-through. The
Basic-auth and `responseMode` settings of the 2026-11-21 amendment apply to a form that starts a
run. A mid-run form's link is its own secret, and its submitter sees the form's completion (message,
redirect or HTML) once the answer is stored.

### Conformance (additive)

A host that implements this amendment MUST, for a stored run reaching a non-entry `@w6w/form` node:

- park the run without running any step after the form, and expose the form's link to whoever can
  read the run;
- serve and validate the form as the run resolved it, and refuse an answer outside its options;
- accept exactly one answer, then resume the run with that answer as the form node's output;
- refuse the link once the run is no longer waiting.

## Amendment — 2026-12-06: the `@w6w/graphql` host node (F-2)

> This section is **additive**. It extends the
> [Reserved internal pseudo-apps](#reserved-internal-pseudo-apps) table with one more id and the
> secret-echo list of the
> [2026-10-30 `@w6w/store` amendment](#amendment--2026-10-30-the-w6wstore-host-node-f-2) with one
> more app; it edits nothing above. It has no companion amendment in
> [`invocation.md`](./invocation.md): the host performs the work.

`@w6w/graphql` is an **internal host node** that **reads** the run's own data stores (the stores of
`@w6w/store`) with a GraphQL query, introspection built in. It is a host node like `@w6w/store`, not
a sandboxed app, and it routes through the one invoke seam (`isInternalApp` is `true`; the engine
reserves the id `GRAPHQL_APP` and nothing more).

### Actions

No param names a scope. Ignored if present: `scope`, `account`, `project`, `tenant`, `subject`,
`input`. A `*` marks a required param.

| action       | type | params                                                                                         | output                      |
| ------------ | ---- | ---------------------------------------------------------------------------------------------- | --------------------------- |
| `query`      | read | `query`* (a GraphQL document), `variables` (json object, or JSON text of one), `operationName` | `{ data, warnings? }`       |
| `introspect` | read | `store` (a store name; omit for every store)                                                   | `{ sdl, stores, warnings }` |

### The schema

The host builds ONE schema per call from the stores of the run's account and project:

- **One root field per store**, named after the store with `-` replaced by `_`, returning a page:
  `<field>(key, keyPrefix, where, orderBy, first = 50, after): <field>_Page!` with
  `<field>_Page { items, nextCursor, totalCount }`. An item carries the entry metadata (`key`,
  `version`, `sizeBytes`, `createdAt`, `updatedAt`, `expiresAt`) and `value`.
- A **table** store's item also has `row: <field>_Row!`, one nullable field per column, typed by the
  column type (`string` → `String`, `number` → `Float`, `integer` → `SafeInt`, `boolean` →
  `Boolean`, `date` → `Date`, `datetime` → `DateTime`). Its `where: <field>_Where` has one filter
  input per column plus `_and`, `_or`, `_not`; its `orderBy` takes up to three
  `{ column, direction }` terms, empty cells sorting last, then by key.
- A **kv** store's `value` has its value type; a **doc** store's is `JSON`. Neither has `where` or
  `orderBy`.
- `_stores(kind)` and `_store(name)` return every store with its kind, size, key column, columns,
  each column's GraphQL type, the filter operators it accepts, whether it can be sorted on, and why
  anything is not exposed. Standard `__schema` / `__type` introspection works over the same schema.
- A store whose field would collide with another store's, with `_stores` / `_store`, or start with
  `__` is **left out** of the schema and reported in `warnings` — never a failure of the query.
- There is **no `Mutation` type**: a mutation fails validation.

Filter operators per column type:

| Type                                    | Operators                                                                   |
| --------------------------------------- | --------------------------------------------------------------------------- |
| `string`                                | `eq` `ne` `in` `nin` `gt` `gte` `lt` `lte` `startsWith` `contains` `isNull` |
| `number`, `integer`, `date`, `datetime` | `eq` `ne` `in` `nin` `gt` `gte` `lt` `lte` `isNull`                         |
| `boolean`                               | `eq` `ne` `isNull`                                                          |

Logic is two-valued: a comparison on an empty cell is false, so `ne` and `nin` match an empty cell
and `_not` inverts exactly. `startsWith` is case-sensitive, `contains` case-insensitive, and both
treat `%` and `_` literally. `datetime` compares instants.

### Bounds

A host MUST bound one call before it reads data: the query's length (20 000 characters) and token
count (5 000), its selection depth (15), introspection list nesting (3), store reads (10 — each page
and each `totalCount` is one), and the rendered result (4 MiB). Exceeding a bound fails the step
with `query_too_complex:` (or `invalid_query:` / `result_too_large:`).

### Errors, echo and spokes

- Any GraphQL error fails the step. A refusal (a parse or validation error, an unknown store, a bad
  cursor, a bound) is a **non-retryable** node error whose message starts with its code; a backend
  failure stays retryable.
- **Secret-echo.** A GraphQL error quotes a variable's value back, and step errors and outputs are
  stored with the run, so `@w6w/graphql` is in the engine's `SECRET_ECHO_APPS` and absent from
  `NON_ECHO_INTERNAL_APPS`: a step whose raw `with` reads a vault secret is refused before invoke.
- **Host-only.** A spoke holds no data stores: the id is in `HOST_INTERNAL_APPS`, a step executed on
  a spoke fails, and a workflow containing one is not spoke-eligible (reason `store_step`, shared
  with `@w6w/store`).

### Conformance (additive)

A host that implements `@w6w/graphql` MUST support exactly `query` and `introspect` and reject any
other action under the id; build the schema only from the run's own account and project, ignoring
any caller-supplied scope; expose no mutation; enforce the bounds above; and classify the id as
secret-echo and host-only.
