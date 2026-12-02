# Changelog

All notable changes to `@w6w/expr` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.1.9]

### Added

- Array items by position in a reference path: `items[-1]` (from the end), `items.first()` and
  `items.last()`, in `{{ }}` markers, inline expressions and readable conditions. They read as the
  dot path `items.0` / `items.-1`, and a `-1` segment saves back as `.last()`. A negative segment
  counts from the end only on an array. New exports `arrayIndex` and `displayRefPath`.

## [0.1.8]

### Changed

- `loop` is a run-scope root (core/rfcs/workflow.md, the 2026-11-25 `loop` amendment) and a reserved
  top-level state key: a `{{ loop.* }}` marker is ours, and `initialState` may not use it.

## [0.1.7]

### Added

- Arithmetic in `{{ }}` (core/rfcs/workflow.md, the 2026-11-25 amendment): `+` `-` `*` `/` `%` and a
  prefix `-`, with JavaScript precedence, lowered to the evaluator's existing numeric operators —
  `{{ nodes.list.output.page + 1 }}` → `{"+":[{"var":"nodes.list.output.page"},1]}`. Before, such a
  marker parsed as one `var` path that never existed and resolved empty. `serializeTemplate` prints
  these payloads as infix, so `{{ ={"+":[1,2]} }}` now round-trips as `{{ 1 + 2 }}`.

## [0.1.6]

### Changed

- `connections` is a run-scope root (core/rfcs/workflow.md, the 2026-11-22 amendment): a
  `{{ connections.<name>.* }}` marker in state config is an expression of ours, no longer a vendor
  placeholder left literal.

## [0.1.5]

### Added

- `now` evaluator operator: the current time, `{ "now": [] }` as an ISO 8601 UTC timestamp
  (`"2026-11-15T03:40:12.345Z"`), `{ "now": ["epoch"] }` as whole seconds since the Unix epoch and
  `{ "now": ["epoch_ms"] }` as milliseconds. The clock is read on every evaluation; an unknown
  format throws `ExprError`.
- `{{ }}` templates spell it `now()`, `now('epoch')` and `now('epoch_ms')`, alone or as an operand
  of a larger inline expression (`{{ now('epoch') > var.deadline ? 'late' : 'on time' }}`), and
  `serializeTemplate` prints it back the same way. It is the only function call the grammar knows;
  `{{ now }}` is still a path, and any other call still falls back as malformed text.

## [0.1.4]

### Added

- `{{ }}` templates accept inline expressions: a ternary `cond ? a : b` (right-associative, so an
  else arm may chain `: cond2 ? b : c`), the comparisons `===` `==` `!==` `!=` `<` `<=` `>` `>=`,
  `&&`, `!`, `||`/`??` inside a larger expression, and parentheses. Operands are paths (bracket
  indexing included), single- or double-quoted strings, numbers, `true`, `false` and `null`.
  `{{ var.a === var.b ? 'option1' : 'option2' }}` parses to
  `{ if: [{ "===": [{ var: "var.a" }, { var: "var.b" }] }, "option1", "option2"] }`.
- Computed bracket keys: an unquoted path inside `[…]` is read at run time and used as the key or
  index — `{{ state[nodes.get_order_1.output.order.contextId] || state.default }}`. It lowers to the
  new `get` operator, nests (`a[b[c]]`) and takes a trailing path (`state[x].a.b`). Quoted and
  numeric brackets stay static path segments. A `secrets` key or base refuses the expression.
- `get` evaluator operator: `{ "get": [<object>, <key>] }` reads one own key or array index, whole
  (a key containing dots is not split); `null` when missing or when the base is not an object.
- `serializeTemplate` prints these expressions back as infix text (strings single-quoted), and
  `parseTemplate(serializeTemplate(x))` is stable. A shape it cannot spell keeps `{{ =<raw> }}`.
- `parseReadableExpression` / `formatReadableExpression` accept and print the ternary too.

### Changed

- `coalesceOperandRefs` also returns the `var` refs of an inline expression (and of an
  `{{ =<jsonlogic> }}` payload of the same shape), so a consumer's root-anchoring check treats it
  like a chain: ours only when every ref is rooted. Previously such a payload was always ours.
- `hasRefusedChainToken` is also true for an inline expression refused because it reads `secrets`.

### Unchanged

- A marker with no inline-only operator (`?`, `:`, a comparison, `&&`, `!`, a parenthesis) parses
  exactly as before: bare paths, `secrets.NAME`, vendor placeholders and flat `||`/`??` chains. A
  single-quoted operand in a flat chain (`{{ a ?? 'x' }}`) is still read as a path.
- Any operand reading `secrets` refuses the whole expression to a plain `var` part, as a chain does.

## [0.1.3]

### Added

- `normalizeRefPath`: a reference path may write an array item or key in brackets —
  `messages[0].id`, `user["name"]`, `user['name']` — and reads as the dot form (`messages.0.id`).
  `{{ }}` markers, `||`/`??` fallback chains and JSONLogic `var` all accept it, and a parsed
  template serializes back in dot form. A quoted key holding `.`, `{` or `}` is left as written.

## [0.1.2]

### Added

- `includes`, `include-any`, and `include-all` membership operators for condition builders and
  workflow expressions. `in` retains its existing behavior.

- The run state tree: `computeStateWrites`, `applyStateOp`, `foldState`, `foldStateLog`,
  `validateStateConfig`, `validateInitialState`, `effectiveStateConfig`, `staticWritePaths`,
  `statePathsOverlap`, `parseStatePath`, the `STATE_LIMITS` / `STATE_FORBIDDEN_KEYS` /
  `STATE_RESERVED_TOP_KEYS` / `STATE_SECRET_MASK` constants and the `State*` types: the one pure
  merge/fold the engine, server and editor share for `Node.state` writes.

## [0.1.1]

### Added

- `matchesParamCondition`, `effectiveParam`, `PARAM_OVERLAY_KEYS` and the `ParamCondition` /
  `ParamOverlay` / `ParamWhen` types: the shared evaluator and overlay for `Param.when`.
- `parseTemplate(input, mode, escape?)` takes an opt-in `TemplateEscape`: with it, `\{{` is read as
  a literal `{{` instead of opening a marker. `TemplateEscape` is exported.

## [0.1.0]

First npm release.

### Added

- Built ESM output with `.d.ts` declarations in `dist/`, published to npm (`npm install @w6w/expr`).
- `w6w-source` export condition resolving to `./mod.ts`, for in-repo tools only.

### Changed

- `package.json` `exports`/`types` now point at `dist/`; the tarball ships `dist`, `LICENSE`,
  `README.md` and `CHANGELOG.md` instead of raw TypeScript sources.
- `deno.json` now declares `"license": "MIT"` (the licence itself is unchanged).
