import { decide } from "../rust-policy.mjs";
import { idSet, normalize, matchSources } from "./recall.mjs";
import { plan } from "./policy.mjs";

function result(sources, omitted) {
  return {
    text: sources.length ? JSON.stringify(sources) : "",
    sources,
    omitted,
  };
}

// Rust ranks and reserves passages. Return the exact cost of each Unicode
// cut to the pool before computing the next share of unused space.
function allocate(rows, required, budget) {
  if (!rows.length) return { excerpts: [], remaining: budget };
  for (const row of rows) {
    row.overhead = JSON.stringify({ ...row.data, text: "" }).length + 1;
  }
  const { selected, share, remaining: left } = plan(rows, required, budget);
  let remaining = left;
  const excerpts = [];
  for (const [i, { row, reserved }] of selected.entries()) {
    const budget = share(reserved, remaining, selected.length - i);
    const { text, cost } = row.size <= budget
      ? { text: row.data.text, cost: row.size }
      : decide("recall", "passage", { text: row.data.text, anchor: row.anchor, budget });
    remaining += reserved - cost;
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
  const rows = matchSources(
    eligible.filter(
      ({ data }) => (!include || include.has(data.id)) && !exclude.has(data.id),
    ),
    query,
  );
  // One bracket is charged here. The per-row comma pays the other one.
  const pinned = allocate(
    rows.filter((row) => row.required),
    true,
    Math.max(0, maxChars - 1),
  );
  const extras = allocate(
    rows.filter((row) => !row.required),
    false,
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
  extractContextHighlights,
  isContextCorrection,
  summarizeUserContext,
  userContextChanges,
} from "./digest.mjs";
