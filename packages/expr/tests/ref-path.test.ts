import { assertEquals } from "jsr:@std/assert@^1.0.0";
import {
  evaluate,
  formatReadableExpression,
  normalizeRefPath,
  parseReadableExpression,
  parseTemplate,
  serializeTemplate,
} from "../mod.ts";

Deno.test("normalizeRefPath: [n], [\"key\"] and ['key'] read as dot segments", () => {
  assertEquals(normalizeRefPath("messages[0].id"), "messages.0.id");
  assertEquals(normalizeRefPath("items[2]"), "items.2");
  assertEquals(normalizeRefPath('user["name"]'), "user.name");
  assertEquals(normalizeRefPath("user['name'].first"), "user.name.first");
  assertEquals(normalizeRefPath("a[ 1 ][2]"), "a.1.2");
});

Deno.test("normalizeRefPath: a dotless path and an unaddressable key are left as written", () => {
  assertEquals(normalizeRefPath("messages.0.id"), "messages.0.id");
  assertEquals(normalizeRefPath("m['a.b']"), "m['a.b']");
  assertEquals(normalizeRefPath("[0].x"), "[0].x");
});

Deno.test("a {{ }} marker with brackets saves back in dot form", () => {
  const parts = parseTemplate("{{ steps.s.output.messages[0].id }}");
  assertEquals(parts, [{ kind: "var", ref: "steps.s.output.messages.0.id" }]);
  assertEquals(serializeTemplate(parts), "{{ steps.s.output.messages.0.id }}");
});

Deno.test("JSONLogic var reads a bracketed array item", () => {
  assertEquals(evaluate({ var: "m[1].id" }, { m: [{ id: "a" }, { id: "b" }] }), "b");
});

Deno.test("items from the end: [-n], .first() and .last()", () => {
  assertEquals(normalizeRefPath("items[-1].id"), "items.-1.id");
  assertEquals(normalizeRefPath("items.first().id"), "items.0.id");
  assertEquals(normalizeRefPath("items.last( ).id"), "items.-1.id");
  const data = { items: [{ id: "a" }, { id: "b" }, { id: "c" }], o: { "-1": "key" } };
  assertEquals(evaluate({ var: "items.last().id" }, data), "c");
  assertEquals(evaluate({ var: "items[-2].id" }, data), "b");
  assertEquals(evaluate({ var: "items.first().id" }, data), "a");
  assertEquals(evaluate({ var: "items.-9" }, data), null, "out of range is missing");
  assertEquals(evaluate({ var: "items.length" }, data), 3, "an array's length still reads");
  assertEquals(evaluate({ var: "o.-1" }, data), "key", "on an object -1 is a key");
  assertEquals(evaluate({ var: "[].last()" }, data), null);
  assertEquals(evaluate({ get: [{ var: "items" }, -1] }, data), { id: "c" });
  assertEquals(evaluate({ var: "e.last()" }, { e: [] }), null, "an empty list has no last item");
});

Deno.test("a {{ }} marker reading from the end saves as .last() / [-n]", () => {
  const parts = parseTemplate(
    "{{ nodes.s.output.items.last().name }} {{ nodes.s.output.items[-2] }}",
  );
  assertEquals(parts[0], { kind: "var", ref: "nodes.s.output.items.-1.name" });
  assertEquals(parts[2], { kind: "var", ref: "nodes.s.output.items.-2" });
  assertEquals(
    serializeTemplate(parts),
    "{{ nodes.s.output.items.last().name }} {{ nodes.s.output.items[-2] }}",
  );
  assertEquals(serializeTemplate(parseTemplate("{{ a.first() }}")), "{{ a.0 }}");
});

Deno.test("inline expressions and readable conditions take .first() / .last() / [-n]", () => {
  const data = { s: [{ v: 1 }, { v: 5 }] };
  const [inline] = parseTemplate("{{ s.last().v > s.first().v }}");
  assertEquals(inline.kind, "expr");
  assertEquals(evaluate((inline as { expr: unknown }).expr, data), true);
  assertEquals(serializeTemplate([inline]), "{{ s.last().v > s.0.v }}");
  const readable = parseReadableExpression("s.last().v == 5 && s[-2].v == 1");
  assertEquals(evaluate(readable, data), true);
  assertEquals(formatReadableExpression(readable), "(s.last().v == 5) && (s[-2].v == 1)");
});
