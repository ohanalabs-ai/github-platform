// 🧾 A strict YAML subset: what a unit file may contain, so a file means exactly one thing. Our own TypeScript, no
// npm dependency.
//
// Accepted: block mappings, block sequences (`- ` items, including `- key: v` mapping items and a bare `-` followed
// by a more indented block), plain scalars, 'single' and "double" quoted scalars (double: \" \\ \n \t \r \/), quoted
// keys, comments (`#` at line start or after whitespace, outside quotes), the empty flow collections `[]` and `{}`,
// `true` `false` `null` `~`, and integers matching ^-?(0|[1-9][0-9]*)$. Every other plain scalar stays a string.
//
// Rejected with `<file>:<line>: <reason>`: tabs in indentation, anchors (&), aliases (*), tags (!), document markers
// (--- / ...), directives (%), block scalars (| >), flow collections with content, complex keys (?), duplicate keys,
// inconsistent indentation, a key without a value, and a plain scalar holding `: `.
//
// `stringify` writes exactly this subset (parse(stringify(x)) deep-equals x for strings, safe integers, booleans,
// null, arrays and plain objects).

export class YamlError extends Error {}

interface Line { n: number; indent: number; text: string }

const INT_RE = /^-?(0|[1-9][0-9]*)$/;

function fail(file: string, n: number, reason: string): never {
  throw new YamlError(`${file}:${n}: ${reason}`);
}

/** Strip a comment outside quotes: `#` at the start or after whitespace. */
function stripComment(s: string, file: string, n: number): string {
  let q: "" | "'" | '"' = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q === '"') {
      if (c === "\\") i++;
      else if (c === '"') q = "";
    } else if (q === "'") {
      if (c === "'") {
        if (s[i + 1] === "'") i++;
        else q = "";
      }
    } else if (c === "#" && (i === 0 || s[i - 1] === " " || s[i - 1] === "\t")) {
      return s.slice(0, i);
    } else if ((c === '"' || c === "'") && (i === 0 || s.slice(0, i).endsWith(": ") || /^(?:- +)+$/.test(s.slice(0, i)))) {
      q = c; // a quote opens only where a key or value starts
    }
  }
  if (q) fail(file, n, `unterminated ${q === '"' ? "double" : "single"}-quoted scalar`);
  return s;
}

function lex(text: string, file: string): Line[] {
  const out: Line[] = [];
  const raw = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  raw.forEach((l, i) => {
    const n = i + 1;
    const lead = /^[ \t]*/.exec(l)![0];
    if (lead.includes("\t")) fail(file, n, "a tab in the indentation (indent with spaces)");
    const body = stripComment(l.slice(lead.length), file, n).replace(/\s+$/, "");
    if (!body) return;
    if (lead.length === 0 && (body === "---" || body === "..." || body.startsWith("--- ") || body.startsWith("... ")))
      fail(file, n, "document markers (--- / ...) are not allowed: one file is one document");
    if (lead.length === 0 && body.startsWith("%")) fail(file, n, "directives (%) are not allowed");
    out.push({ n, indent: lead.length, text: body });
  });
  return out;
}

function parseDouble(s: string, file: string, n: number): { value: string; rest: string } {
  let v = "";
  for (let i = 1; i < s.length; i++) {
    const c = s[i];
    if (c === '"') return { value: v, rest: s.slice(i + 1) };
    if (c === "\\") {
      const e = s[++i];
      const map: Record<string, string> = { '"': '"', "\\": "\\", n: "\n", t: "\t", r: "\r", "/": "/" };
      if (e === undefined || !(e in map)) fail(file, n, `unsupported escape \\${e ?? ""} in a double-quoted scalar (use \\" \\\\ \\n \\t \\r)`);
      v += map[e];
    } else v += c;
  }
  return fail(file, n, "unterminated double-quoted scalar");
}

function parseSingle(s: string, file: string, n: number): { value: string; rest: string } {
  let v = "";
  for (let i = 1; i < s.length; i++) {
    if (s[i] === "'") {
      if (s[i + 1] === "'") { v += "'"; i++; continue; }
      return { value: v, rest: s.slice(i + 1) };
    }
    v += s[i];
  }
  return fail(file, n, "unterminated single-quoted scalar");
}

function indicatorCheck(s: string, file: string, n: number, what: string): void {
  const c = s[0];
  if (c === "&") fail(file, n, `anchors (&) are not allowed in a ${what}`);
  if (c === "*") fail(file, n, `aliases (*) are not allowed in a ${what}`);
  if (c === "!") fail(file, n, `tags (!) are not allowed in a ${what}`);
  if (c === "|" || c === ">") fail(file, n, "block scalars (| >) are not allowed: use one quoted line with \\n");
  if (c === "[" || c === "{") fail(file, n, "flow collections with content are not allowed: use a block mapping or sequence ([] and {} only when empty)");
  if (c === "?") fail(file, n, "complex keys (?) are not allowed");
  if (c === "%" || c === "@" || c === "`") fail(file, n, `a plain ${what} cannot start with ${c}; quote it`);
}

function scalar(s: string, file: string, n: number): unknown {
  if (s[0] === '"' || s[0] === "'") {
    const { value, rest } = s[0] === '"' ? parseDouble(s, file, n) : parseSingle(s, file, n);
    if (rest.trim()) fail(file, n, `unexpected text after a quoted scalar: ${rest.trim()}`);
    return value;
  }
  if (s === "[]") return [];
  if (s === "{}") return {};
  indicatorCheck(s, file, n, "value");
  if (s.includes(": ") || s.endsWith(":")) fail(file, n, "a plain value holds `: `; quote it (or this is a key whose nested value is on the same line)");
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null" || s === "~") return null;
  if (INT_RE.test(s)) {
    const v = Number(s);
    return Number.isSafeInteger(v) ? v : s;
  }
  return s;
}

/** `key: rest` → key and the text after `:` (trimmed); null when the line is not a mapping entry. */
function splitKey(t: string, file: string, n: number): { key: string; rest: string } | null {
  if (t[0] === '"' || t[0] === "'") {
    const { value, rest } = t[0] === '"' ? parseDouble(t, file, n) : parseSingle(t, file, n);
    const r = rest.replace(/^\s+/, "");
    if (r === ":" || r.startsWith(": ")) return { key: value, rest: r.slice(1).trim() };
    return null;
  }
  const m = /^([^\s].*?):(?: (.*)|)$/.exec(t);
  if (!m) return null;
  indicatorCheck(m[1], file, n, "key");
  if (m[1].includes(": ")) return null;
  return { key: m[1], rest: (m[2] ?? "").trim() };
}

const isSeqItem = (t: string) => t === "-" || t.startsWith("- ");

function setKey(obj: Record<string, unknown>, key: string, v: unknown): void {
  Object.defineProperty(obj, key, { value: v, enumerable: true, writable: true, configurable: true });
}

class Parser {
  lines: Line[];
  i = 0;
  file: string;
  constructor(lines: Line[], file: string) {
    this.lines = lines;
    this.file = file;
  }

  node(indent: number): unknown {
    const l = this.lines[this.i];
    return isSeqItem(l.text) ? this.seq(indent) : this.map(indent);
  }

  /** after a node at `indent` ends, the next line must belong to an enclosing level */
  ended(indent: number): void {
    const next = this.lines[this.i];
    if (next && next.indent > indent) fail(this.file, next.n, "inconsistent indentation");
  }

  seq(indent: number): unknown[] {
    const out: unknown[] = [];
    while (this.i < this.lines.length) {
      const l = this.lines[this.i];
      if (l.indent < indent) break;
      if (l.indent > indent) fail(this.file, l.n, "inconsistent indentation");
      if (!isSeqItem(l.text)) break; // `key:` followed by a sequence at the key's own indent: the next entry
      const after = l.text === "-" ? "" : l.text.slice(2);
      const rest = after.replace(/^ +/, "");
      if (!rest) {
        this.i++;
        const next = this.lines[this.i];
        if (!next || next.indent <= indent) fail(this.file, l.n, "a sequence item without a value; write null or ~");
        out.push(this.node(next.indent));
        continue;
      }
      const inner = indent + 2 + (after.length - rest.length);
      if (!(rest[0] === '"' || rest[0] === "'") && isSeqItem(rest)) fail(this.file, l.n, "a nested sequence on the item line; put it on the next line, indented");
      const kv = splitKey(rest, this.file, l.n);
      if (kv) {
        // `- key: v`: a mapping whose first entry sits on the item line, at column `inner`
        this.lines[this.i] = { n: l.n, indent: inner, text: rest };
        out.push(this.map(inner));
      } else {
        out.push(scalar(rest, this.file, l.n));
        this.i++;
      }
    }
    return out;
  }

  map(indent: number): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    while (this.i < this.lines.length) {
      const l = this.lines[this.i];
      if (l.indent < indent) break;
      if (l.indent > indent) fail(this.file, l.n, "inconsistent indentation");
      if (isSeqItem(l.text)) fail(this.file, l.n, "a sequence item where a mapping entry was expected");
      const kv = splitKey(l.text, this.file, l.n);
      if (!kv) fail(this.file, l.n, "expected `key: value`");
      if (Object.prototype.hasOwnProperty.call(out, kv.key)) fail(this.file, l.n, `duplicate key ${JSON.stringify(kv.key)}`);
      this.i++;
      if (kv.rest) {
        setKey(out, kv.key, scalar(kv.rest, this.file, l.n));
        continue;
      }
      const next = this.lines[this.i];
      if (next && next.indent > indent) setKey(out, kv.key, this.node(next.indent));
      else if (next && next.indent === indent && isSeqItem(next.text)) setKey(out, kv.key, this.seq(indent));
      else fail(this.file, l.n, `key ${JSON.stringify(kv.key)} has no value; write null or ~`);
      this.ended(indent);
    }
    return out;
  }
}

/** Parse one file of the strict subset. An empty file is null. */
export function parse(text: string, file: string): unknown {
  const lines = lex(text, file);
  if (!lines.length) return null;
  if (lines[0].indent !== 0) fail(file, lines[0].n, "inconsistent indentation (the document starts indented)");
  const p = new Parser(lines, file);
  const first = lines[0];
  if (!isSeqItem(first.text) && !splitKey(first.text, file, first.n)) {
    const v = scalar(first.text, file, first.n);
    if (lines.length > 1) fail(file, lines[1].n, "a scalar document has one line only");
    return v;
  }
  const v = p.node(0);
  if (p.i < lines.length) fail(file, lines[p.i].n, "inconsistent indentation or a mapping entry after a top-level sequence");
  return v;
}

// ── writer ───────────────────────────────────────────────────────────────────────────────────────────────────────

const PLAIN_RE = /^[A-Za-z0-9_./+=@$()-][A-Za-z0-9_ ./:+=@$(),-]*$/;

/** A string as the subset writes it: plain when parse() reads it back as the same string, else double-quoted. */
export function quote(s: string): string {
  const plainOk =
    PLAIN_RE.test(s) && !/\s$/.test(s) && !s.includes(": ") && !s.endsWith(":") && !s.includes(" #") &&
    !["true", "false", "null", "~", "-"].includes(s) && !INT_RE.test(s) && !s.startsWith("- ") && !s.startsWith("@");
  if (plainOk) return s;
  let out = '"';
  for (const c of s) {
    if (c === '"') out += '\\"';
    else if (c === "\\") out += "\\\\";
    else if (c === "\n") out += "\\n";
    else if (c === "\t") out += "\\t";
    else if (c === "\r") out += "\\r";
    else if (c < " " || c === "\x7f") throw new YamlError(`cannot write control character U+${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
    else out += c;
  }
  return out + '"';
}

function scalarText(v: unknown, path: string): string | null {
  if (v === null) return "null";
  if (typeof v === "boolean") return String(v);
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new YamlError(`${path}: only safe integers can be written (got ${v})`);
    return String(v);
  }
  if (typeof v === "string") return quote(v);
  if (Array.isArray(v) && !v.length) return "[]";
  if (v && typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length) return "{}";
  if (v === undefined || typeof v === "function" || typeof v === "symbol" || typeof v === "bigint")
    throw new YamlError(`${path}: cannot write a ${typeof v}`);
  return null; // a non-empty collection
}

function writeMap(o: Record<string, unknown>, indent: number, path: string, out: string[], firstPrefix?: string): void {
  const pad = " ".repeat(indent);
  let first = true;
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined) continue;
    const lead = first && firstPrefix !== undefined ? firstPrefix : pad;
    first = false;
    const s = scalarText(v, `${path}.${k}`);
    if (s !== null) out.push(`${lead}${quote(k)}: ${s}`);
    else {
      out.push(`${lead}${quote(k)}:`);
      if (Array.isArray(v)) writeSeq(v, indent + 2, `${path}.${k}`, out);
      else writeMap(v as Record<string, unknown>, indent + 2, `${path}.${k}`, out);
    }
  }
}

function writeSeq(a: unknown[], indent: number, path: string, out: string[]): void {
  const pad = " ".repeat(indent);
  a.forEach((v, i) => {
    const s = scalarText(v, `${path}[${i}]`);
    if (s !== null) out.push(`${pad}- ${s}`);
    else if (Array.isArray(v)) {
      out.push(`${pad}-`);
      writeSeq(v, indent + 2, `${path}[${i}]`, out);
    } else writeMap(v as Record<string, unknown>, indent + 2, `${path}[${i}]`, out, `${pad}- `);
  });
}

/** Write a value in the strict subset (2-space indentation, sequences indented under their key). */
export function stringify(v: unknown): string {
  const s = scalarText(v, "$");
  if (s !== null) return s + "\n";
  const out: string[] = [];
  if (Array.isArray(v)) writeSeq(v, 0, "$", out);
  else writeMap(v as Record<string, unknown>, 0, "$", out);
  return out.join("\n") + "\n";
}
