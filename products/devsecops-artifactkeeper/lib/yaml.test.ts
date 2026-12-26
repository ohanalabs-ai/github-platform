import { test } from "node:test";
import assert from "node:assert/strict";
import { parse, quote, stringify, YamlError } from "./yaml.ts";

const F = "u.yaml";
const p = (s: string) => parse(s, F);
const rejects = (s: string, re: RegExp) => assert.throws(() => p(s), (e: unknown) => e instanceof YamlError && re.test((e as Error).message), `expected ${re}`);

// ── accepted ────────────────────────────────────────────────────────────────────────────────────────────────────

test("a unit file: block mapping, sequence of mappings, nested sequence of mappings", () => {
  const text = [
    "schema_version: 1",
    "repositories:",
    "  - key: maven-ohanalabs-ai-virtual",
    "    format: maven",
    "    repo_type: virtual",
    "    members:",
    "      - key: maven-apache-org-remote",
    "        priority: 1",
    "      - key: maven-ohanalabs-ai-local",
    "        priority: 2",
    "  - key: maven-ohanalabs-ai-local",
    "    format: maven",
  ].join("\n");
  assert.deepEqual(p(text), {
    schema_version: 1,
    repositories: [
      { key: "maven-ohanalabs-ai-virtual", format: "maven", repo_type: "virtual", members: [{ key: "maven-apache-org-remote", priority: 1 }, { key: "maven-ohanalabs-ai-local", priority: 2 }] },
      { key: "maven-ohanalabs-ai-local", format: "maven" },
    ],
  });
});

test("a sequence at its key's own indent", () => {
  assert.deepEqual(p("a:\n- 1\n- 2\nb: x"), { a: [1, 2], b: "x" });
});

test("plain scalars stay strings: URLs, dotted versions, words", () => {
  assert.deepEqual(p("u: https://registry-1.docker.io\nv: 1.5\nw: hello world\nx: a:b"), { u: "https://registry-1.docker.io", v: "1.5", w: "hello world", x: "a:b" });
});

test("literals: true false null ~ and integers", () => {
  assert.deepEqual(p("a: true\nb: false\nc: null\nd: ~\ne: 0\nf: -42\ng: 3600"), { a: true, b: false, c: null, d: null, e: 0, f: -42, g: 3600 });
});

test("not integers: leading zero, plus sign, exponent, too large", () => {
  assert.deepEqual(p("a: 007\nb: +1\nc: 1e3\nd: 12345678901234567890"), { a: "007", b: "+1", c: "1e3", d: "12345678901234567890" });
});

test("double-quoted scalars with escapes", () => {
  assert.deepEqual(p('a: "say \\"hi\\""\nb: "back\\\\slash"\nc: "line\\nbreak"\nd: "true"\ne: "42"'), { a: 'say "hi"', b: "back\\slash", c: "line\nbreak", d: "true", e: "42" });
});

test("single-quoted scalars, '' is a quote", () => {
  assert.deepEqual(p("a: 'it''s'\nb: '# not a comment'"), { a: "it's", b: "# not a comment" });
});

test("comments at line start and after whitespace, never inside quotes or a word", () => {
  assert.deepEqual(p("# header\na: x # trailing\n  # indented comment\nb: \"x # y\"\nc: a#b"), { a: "x", b: "x # y", c: "a#b" });
});

test("empty flow collections", () => {
  assert.deepEqual(p("a: []\nb: {}\nc:\n  - []\n  - {}"), { a: [], b: {}, c: [[], {}] });
});

test("quoted keys and a bare `-` item with a nested block", () => {
  assert.deepEqual(p('"a b": 1\nlist:\n  -\n    - x\n  - y'), { "a b": 1, list: [["x"], "y"] });
});

test("an empty file is null; CRLF and a BOM are fine", () => {
  assert.equal(p(""), null);
  assert.equal(p("# only a comment\n\n"), null);
  assert.deepEqual(p("\uFEFFa: 1\r\nb: 2\r\n"), { a: 1, b: 2 });
});

test("__proto__ is an ordinary key, not a prototype", () => {
  const v = p("__proto__: x") as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(v), Object.prototype);
  assert.equal(v["__proto__"], "x");
});

// ── rejected, each with file and line ─────────────────────────────────────────────────────────────────────────

test("rejects a tab in the indentation", () => rejects("a:\n\tb: 1", /^u\.yaml:2: a tab in the indentation/));
test("rejects anchors", () => rejects("a: &x 1", /^u\.yaml:1: anchors/));
test("rejects aliases", () => rejects("a: 1\nb: *x", /^u\.yaml:2: aliases/));
test("rejects tags", () => rejects("a: !!str 1", /^u\.yaml:1: tags/));
test("rejects a document start marker", () => rejects("---\na: 1", /^u\.yaml:1: document markers/));
test("rejects a document end marker", () => rejects("a: 1\n...", /^u\.yaml:2: document markers/));
test("rejects a literal block scalar", () => rejects("a: |\n  text", /^u\.yaml:1: block scalars/));
test("rejects a folded block scalar", () => rejects("a: >\n  text", /^u\.yaml:1: block scalars/));
test("rejects a flow sequence with content", () => rejects("a: [1, 2]", /^u\.yaml:1: flow collections/));
test("rejects a flow mapping with content", () => rejects("a: {b: 1}", /^u\.yaml:1: flow collections/));
test("rejects a flow item in a sequence", () => rejects("a:\n  - {b: 1}", /^u\.yaml:2: flow collections/));
test("rejects duplicate keys", () => rejects("a: 1\nb: 2\na: 3", /^u\.yaml:3: duplicate key "a"/));
test("rejects duplicate keys inside a sequence item", () => rejects("l:\n  - k: 1\n    k: 2", /^u\.yaml:3: duplicate key "k"/));
test("rejects inconsistent indentation (deeper sibling)", () => rejects("a:\n  b: 1\n   c: 2", /^u\.yaml:3: inconsistent indentation/));
test("rejects inconsistent indentation (between levels)", () => rejects("a:\n    b: 1\n  c: 2", /^u\.yaml:3: inconsistent indentation/));
test("rejects an indented document start", () => rejects("  a: 1", /^u\.yaml:1: inconsistent indentation/));
test("rejects a key without a value at the end", () => rejects("a: 1\nb:", /^u\.yaml:2: key "b" has no value/));
test("rejects a key without a value before a sibling", () => rejects("a:\nb: 1", /^u\.yaml:1: key "a" has no value/));
test("rejects a sequence item without a value", () => rejects("a:\n  -\nb: 1", /^u\.yaml:2: a sequence item without a value/));
test("rejects `: ` inside a plain value", () => rejects("a: b: c", /^u\.yaml:1: a plain value holds `: `/));
test("rejects complex keys and directives", () => {
  rejects("? a\n: b", /^u\.yaml:1: (complex keys|expected)/);
  rejects("%YAML 1.2\na: 1", /^u\.yaml:1: directives/);
});
test("rejects an unterminated quote and an unknown escape", () => {
  rejects('a: "open', /^u\.yaml:1: unterminated double-quoted/);
  rejects("a: 'open", /^u\.yaml:1: unterminated single-quoted/);
  rejects('a: "\\x41"', /^u\.yaml:1: unsupported escape/);
});
test("rejects text after a quoted scalar and a line that is not `key: value`", () => {
  rejects('a: "x" y', /^u\.yaml:1: unexpected text after a quoted scalar/);
  rejects("a: 1\njust words", /^u\.yaml:2: expected `key: value`/);
});
test("rejects a mapping entry where a sequence item belongs, and vice versa", () => {
  rejects("a: 1\n- b", /^u\.yaml:2: a sequence item where a mapping entry was expected/);
  rejects("- a\nb: 1", /^u\.yaml:2: /);
});

// ── writer ───────────────────────────────────────────────────────────────────────────────────────────────────────

test("quote: plain when safe, double-quoted when it would be read as something else", () => {
  assert.equal(quote("docker-ghcr-io-remote"), "docker-ghcr-io-remote");
  assert.equal(quote("https://ghcr.io"), "https://ghcr.io");
  for (const s of ["true", "null", "~", "42", "-1", "", " lead", "trail ", "a: b", "a:", "#x", "x #y", "&a", "*a", "!t", "|", ">", "[x", "{x", "- x", "-", "'q", '"q', "@x", "%x", "?x", "a\nb"])
    assert.notEqual(quote(s)[0], s[0] === '"' ? "x" : s[0] || "x", `${JSON.stringify(s)} must be quoted`);
});

test("round trip: parse(stringify(x)) deep-equals x", () => {
  const x = {
    schema_version: 1,
    exported_at: "2026-12-25T08:00:00Z",
    repositories: [
      { key: "docker-docker-io-remote", name: "docker-docker-io-remote", format: "docker", repo_type: "remote", visibility: "private", upstream_url: "https://registry-1.docker.io", cache_ttl_seconds: 3600, promotion_only: false, description: null },
      { key: "maven-planeo-dev-virtual", name: "maven: planeo # dev", format: "maven", repo_type: "virtual", visibility: "private", members: [{ key: "maven-apache-org-remote", priority: 1 }], routing_rules: [], upstream_filter: {} },
    ],
    odd: { "a b": "x", "true": "1.5", "42": "007", "-": "- x", quote: "say \"hi\"\\ \n\t\r", nested: [[1, [true]], {}, [], "~", "null", " sp "], unicode: "ção — ✓" },
    neg: -7,
  };
  const text = stringify(x);
  assert.deepEqual(parse(text, "w.yaml"), x);
  assert.equal(stringify(parse(text, "w.yaml")), text, "stable");
});

test("round trip: top-level sequences and scalars", () => {
  for (const x of [[1, "a", { k: [] }], "plain", 0, true, null, [], {}]) assert.deepEqual(parse(stringify(x), "w.yaml"), x);
});

test("the writer refuses what the parser could not read back", () => {
  assert.throws(() => stringify({ a: 1.5 }), /only safe integers/);
  assert.throws(() => stringify({ a: "\u0001" }), /control character/);
  assert.throws(() => stringify([undefined]), /cannot write a undefined/);
});
