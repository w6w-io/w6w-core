/**
 * Bracket indexing in a reference path: `messages[0].id` and `user["name"]` read as
 * `messages.0.id` and `user.name` — the dot form every path walker splits on. An index or
 * quoted key that holds `.`, `{` or `}` is left as written: it has no dot spelling.
 *
 * Counting from the end: `items[-1]` is the last item and `items[-2]` the one before it, read as
 * `items.-1` / `items.-2`. `items.first()` and `items.last()` are the same as `items[0]` and
 * `items[-1]`. A negative segment counts from the end only on an array; on an object it is the
 * key as written.
 */
const BRACKET = /\[\s*(?:(-?\d+)|"([^"\\.{}]*)"|'([^'\\.{}]*)')\s*\]/g;
const FIRST_LAST = /\.(first|last)\(\s*\)/g;

/** The dot spelling of a path written with `[n]` / `["key"]` / `.first()` / `.last()` segments. */
export function normalizeRefPath(path: string): string {
  let out = path;
  if (out.includes("[")) {
    out = out.replace(
      BRACKET,
      (whole, n: string | undefined, dq: string | undefined, sq: string | undefined, at: number) =>
        at === 0 ? whole : `.${n ?? dq ?? sq}`,
    );
  }
  if (out.includes("(")) {
    out = out.replace(FIRST_LAST, (_, which) => which === "first" ? ".0" : ".-1");
  }
  return out;
}

const INDEX = /^-?(?:0|[1-9]\d*)$/;

/**
 * The array position a path segment names on an array of `length` items: `0`, `1`, … from the
 * start, `-1` (the last item), `-2`, … from the end. `undefined` when the segment is not an
 * integer or falls outside the array.
 */
export function arrayIndex(length: number, segment: string | number): number | undefined {
  const n = typeof segment === "number"
    ? segment
    : typeof segment === "string" && INDEX.test(segment)
    ? Number(segment)
    : NaN;
  if (!Number.isSafeInteger(n)) return undefined;
  const at = n < 0 ? length + n : n;
  return at >= 0 && at < length ? at : undefined;
}

/**
 * A dot path as an author reads it: a `-1` segment prints as `.last()` and any other negative
 * index as `[-n]`. {@link normalizeRefPath} reads either spelling back to the same dot path.
 */
export function displayRefPath(path: string): string {
  if (!path.includes(".-")) return path;
  return path.replace(
    /\.(-(?:0|[1-9]\d*))(?=\.|$)/g,
    (_, n: string) => n === "-1" ? ".last()" : `[${n}]`,
  );
}
