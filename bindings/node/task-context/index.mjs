import { idSet, normalize, rankSources } from "./recall.mjs";
export { extractContextHighlights } from "./recall.mjs";

const graphemes = new Intl.Segmenter("und", { granularity: "grapheme" });
// Count JSON escapes in validated, well-formed strings. A large source can
// expand sixfold when stringified even if only a short passage will be used.
function cost(text) {
  let size = text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 34 || c === 92) size++;
    else if (c < 32)
      size += (c >= 8 && c <= 10) || c === 12 || c === 13 ? 1 : 5;
  }
  return size;
}

function result(sources, omitted) {
  return {
    text: sources.length ? JSON.stringify(sources) : "",
    sources,
    omitted,
  };
}

function passage(row, budget) {
  const { text } = row.data;
  if (row.size <= budget) return text;
  const { segments, hit } = row;
  let start = hit.index;
  let end = start + hit.segment.length;
  const render = () =>
    (start ? "…" : "") +
    text.slice(start, end) +
    (end < text.length ? "…" : "");
  let left = budget - cost(render());
  // Stay on grapheme boundaries, including ZWJ sequences. Count encoded
  // characters, refunding the ellipsis when an endpoint is reached.
  function extend(side, limit) {
    let used = 0;
    while (side === "left" ? start > 0 : end < text.length) {
      const { index, segment } = segments.containing(
        side === "left" ? start - 1 : end,
      );
      const next = index + segment.length;
      const edge = side === "left" ? index === 0 : next === text.length;
      const added = cost(segment) - Number(edge);
      if (added > limit - used) break;
      used += added;
      if (side === "left") start = index;
      else end = next;
    }
    return used;
  }
  left -= extend("left", Math.floor(left / 3));
  left -= extend("right", left);
  extend("left", left);
  return render();
}

// Reserve distinct passages before filling in long documents. Keep each
// required passage even if one earlier document is larger than the budget.
function allocate(rows, remaining) {
  const selected = [];
  for (const row of rows) {
    const overhead = JSON.stringify({ ...row.data, text: "" }).length + 1;
    if (remaining < overhead + 1 && !row.required) continue;
    row.size = cost(row.data.text);
    const limit = remaining - overhead;
    if (!row.required && limit < Math.min(row.size, 24)) continue;
    if (row.whole) row.budget = row.size;
    else row.budget = row.required ? 0 : Math.min(limit, 192, row.size);
    if (row.budget < row.size) {
      const segments = graphemes.segment(row.data.text);
      const hit = segments.containing(row.anchor);
      const minimum =
        cost(hit.segment) +
        Number(hit.index > 0) +
        Number(hit.index + hit.segment.length < row.data.text.length);
      row.budget = Math.max(row.budget, minimum);
      row.segments = segments;
      row.hit = hit;
    }
    // A whole record or even a single cluster can exceed the remaining
    // space. Do not charge an optional row that cannot yield a passage.
    if (row.budget > limit) {
      if (!row.required) continue;
      throw new RangeError("Required context exceeds maxChars");
    }
    selected.push(row);
    remaining -= overhead + row.budget;
  }
  // Redistribute spare space, starting with shorter passages. A long source
  // never consumes the space reserved for another required excerpt.
  selected.sort((a, b) => a.size - a.budget - (b.size - b.budget));
  const excerpts = [];
  for (const [i, row] of selected.entries()) {
    const available =
      row.budget + Math.floor(remaining / (selected.length - i));
    const text = passage(row, available);
    remaining += row.budget - cost(text);
    excerpts.push({ index: row.index, data: { ...row.data, text } });
  }
  return { excerpts, remaining };
}

export function buildTaskContext({
  sources,
  query,
  maxChars,
  includeIds,
  excludeIds = [],
}) {
  if (!Number.isSafeInteger(maxChars) || maxChars < 0)
    throw new RangeError("Invalid maxChars");
  const eligible = normalize(sources);
  const include = includeIds === undefined ? undefined : idSet(includeIds);
  if (include) {
    const known = new Set(eligible.map((row) => row.data.id));
    for (const id of include)
      if (!known.has(id)) throw new Error("Unknown context source");
  }
  const exclude = idSet(excludeIds);
  const rows = rankSources(
    eligible.filter(
      ({ data }) => (!include || include.has(data.id)) && !exclude.has(data.id),
    ),
    query,
  );
  // One bracket is charged here. The per-row comma pays the other one.
  const pinned = allocate(
    rows.filter((row) => row.required),
    maxChars - 1,
  );
  const extras = allocate(
    rows.filter((row) => !row.required),
    pinned.remaining,
  );
  const selected = [...pinned.excerpts, ...extras.excerpts]
    .sort((a, b) => a.index - b.index)
    .map((row) => row.data);
  return result(selected, rows.length - selected.length);
}

export function restrictTaskContext(context, authorizedIds) {
  if (!Number.isSafeInteger(context.omitted) || context.omitted < 0)
    throw new RangeError("Invalid omitted count");
  const allowed = idSet(authorizedIds);
  const rows = normalize(context.sources).filter((row) =>
    allowed.has(row.data.id),
  );
  return result(
    rows.map((row) => row.data),
    context.omitted,
  );
}

export {
  isContextCorrection,
  summarizeUserContext,
  userContextChanges,
} from "./digest.mjs";
