// No model calls, implicit access to history, or process-wide content cache.
const types = new Set([
  "user",
  "assistant",
  "memory",
  "file",
  "summary",
  "decision",
]);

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
    if (
      !types.has(kind) ||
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
    rows.push({ data, required, whole, priority, index: rows.length });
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

export function highlight(data) {
  if (data.kind !== "user") return;
  // Pick the latest matching sentence so an in-turn correction wins.
  let found,
    start = 0;
  // Preserve decimal points and dotted identifiers inside sentences.
  const boundary = /[。！？!?\r\n]|\.(?=\s|$)|$/gu;
  for (const match of data.text.matchAll(boundary)) {
    const end = match.index + match[0].length;
    const sentence = data.text.slice(start, end);
    for (const [category, re] of cues) {
      const index = sentence.search(re);
      if (index < 0) continue;
      found = {
        entry: { ...data, text: sentence.trim(), category },
        anchor: start + index,
      };
      break;
    }
    start = end;
  }
  return found;
}

export function extractContextHighlights({
  sources,
  maxItems = 24,
  previous,
  authorizedIds,
}) {
  if (!Number.isSafeInteger(maxItems) || maxItems < 0)
    throw new RangeError("Invalid maxItems");
  const allowed = authorizedIds === undefined ? null : idSet(authorizedIds);
  if (previous !== undefined && !allowed)
    throw new TypeError("Reauthorize previous context IDs");
  const rows = normalize(sources);
  const replaced = new Set(rows.map((row) => row.data.id));
  const latest = new Map();
  for (const { data } of [
    ...normalize(previous ?? []).filter((row) => !replaced.has(row.data.id)),
    ...rows,
  ]) {
    if (allowed && !allowed.has(data.id)) continue;
    const entry = highlight(data)?.entry;
    if (!entry) continue;
    latest.delete(entry.text);
    latest.set(entry.text, entry);
  }
  return maxItems ? [...latest.values()].slice(-maxItems) : [];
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

const weights = {
  user: 3,
  assistant: 1,
  decision: 9,
  memory: 8,
  summary: 4,
  file: 2,
};

export function rankSources(rows, query) {
  if (typeof query !== "string" || !query.isWellFormed())
    throw new TypeError("Invalid query");
  const terms = new Set();
  for (const [term] of words(query)) {
    if (!stop.has(term)) terms.add(term);
    if (terms.size === 96) break;
  }

  for (const [position, row] of rows.entries()) {
    const { kind, text, label } = row.data;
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
    let score = weights[kind] + Math.min(8, matched.size) * 9;
    if (kind === "user") {
      const hit = highlight(row.data);
      if (hit) {
        score += 6;
        anchor ??= hit.anchor;
      }
    }
    // Extra weight for the few newest records, with insertion order as tie-breaker.
    row.score = score + Math.max(0, 6 - (rows.length - 1 - position));
    row.anchor = anchor ?? text.search(/\S/u);
  }
  return rows.sort(
    (a, b) =>
      Number(b.required) - Number(a.required) ||
      b.priority - a.priority ||
      b.score - a.score ||
      b.index - a.index,
  );
}
