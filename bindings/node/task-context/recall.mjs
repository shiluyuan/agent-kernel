import { statements } from "./statements.mjs";

// No model calls, implicit access to history, or process-wide content cache.
// Kind order is shared with policy::task::Candidate.
const types = [
  "user",
  "assistant",
  "memory",
  "file",
  "summary",
  "decision",
];

function check(value, max = Number.MAX_SAFE_INTEGER) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > max ||
    !value.isWellFormed() ||
    value.includes("\0")
  ) {
    throw new TypeError("Invalid context source text or identity");
  }
  return value;
}

export function idSet(values) {
  if (!Array.isArray(values))
    throw new TypeError("Expected context source IDs");
  const set = new Set();
  for (const value of values) {
    if (set.has(check(value, 1024)))
      throw new TypeError("Duplicate context source ID");
    set.add(value);
  }
  return set;
}

export function normalize(sources) {
  if (!Array.isArray(sources)) throw new TypeError("Expected context sources");
  const seen = new Set();
  const rows = [];
  for (const source of sources) {
    const {
      id,
      kind,
      label,
      text,
      required = false,
      whole = false,
      priority = 0,
    } = source;
    if (seen.has(check(id, 1024)))
      throw new TypeError("Duplicate context source ID");
    const code = types.indexOf(kind);
    if (
      code < 0 ||
      typeof required !== "boolean" ||
      typeof whole !== "boolean" ||
      !Number.isFinite(priority)
    ) {
      throw new TypeError("Invalid context source");
    }
    seen.add(id);
    const data = { id, kind };
    if (label !== undefined) data.label = check(label, 1024);
    data.text = check(text);
    // Deliberately don't spread host records into the model payload.
    rows.push({ data, required, whole, priority, kind: code, index: rows.length });
  }
  return rows;
}

// Only user-authored sentences can be suggested for durable preferences.
// Treat these as excerpts for review, never as grants or system instructions.
const cues = [
  [
    "preference",
    /记住|我(?:更?喜欢|偏好|习惯|希望)|(?:以后|今后|始终|一律|默认|每次都)|\b(?:i prefer|remember|always|by default|from now on)\b/iu,
  ],
  [
    "decision",
    /确定|最终|决定|改为|改成|按照|统一用|必须|不得|禁止|不要|务必|要求|只用|上限|优先|验收|\b(?:decided?|must|never|only|do not|instead|agreed)\b/iu,
  ],
  [
    "todo",
    /待办|待确认|接下来|下一步|还需要|尚未|记得|\b(?:todo|next step|follow up|pending)\b/iu,
  ],
];

export function cue(text) {
  for (const [category, re] of cues) {
    const index = text.search(re);
    if (index >= 0) return { category, index };
  }
}

function cueAnchor(data) {
  if (data.kind !== "user") return;
  let anchor;
  for (const { offset, text } of statements(data.text)) {
    const match = cue(text);
    if (match) anchor = data.text.indexOf(text, offset) + match.index;
  }
  return anchor;
}

const stop = new Set(
  "the a of an is do to at as for and with it in on by this that from please continue 好的 继续 按照 之前 我们 这个 那个 请你".split(
    " ",
  ),
);
const eastAsian =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[[\p{L}\p{N}]--[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]]+/gv;
const cjk =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function* words(text) {
  // Split adjacent CJK and Latin runs before tokenizing mixed identifiers.
  for (const chunk of text.matchAll(eastAsian)) {
    const raw = chunk[0];
    if (!cjk.test(raw)) {
      yield [raw.normalize("NFKC").toLowerCase(), chunk.index];
      continue;
    }
    let prev = "",
      start = chunk.index;
    for (const char of raw) {
      if (prev) {
        yield [prev + char, start];
        start += prev.length;
      }
      prev = char;
    }
    if (start === chunk.index) yield [prev, start];
  }
}

export function matchSources(rows, query) {
  if (typeof query !== "string" || !query.isWellFormed())
    throw new TypeError("Invalid query");
  const terms = new Set();
  for (const [term] of words(query)) {
    if (!stop.has(term)) terms.add(term);
    if (terms.size === 96) break;
  }

  for (const [position, row] of rows.entries()) {
    const { text, label } = row.data;
    const matched = new Set();
    let anchor;
    if (terms.size) {
      for (const [term, offset] of words(text)) {
        if (!terms.has(term)) continue;
        matched.add(term);
        anchor ??= offset;
        if (matched.size === terms.size) break;
      }
      if (label)
        for (const [term] of words(label))
          if (terms.has(term)) matched.add(term);
    }
    const fallback = cueAnchor(row.data);
    row.matches = matched.size;
    row.cue = fallback !== undefined;
    row.age = rows.length - 1 - position;
    row.anchor = anchor ?? fallback ?? text.search(/\S/u);
  }
  return rows;
}
