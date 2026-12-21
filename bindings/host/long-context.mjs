// Read the recent suffix in full. Bound older rows before SQLite returns
// them to JS, retaining the opening request and latest pre-window constraint.
export function contextRows(sql, session) {
  const total = sql(
    "SELECT count(*) AS n FROM single_turn WHERE session=? AND status='succeeded'",
  ).get(session).n;
  const recent = sql(
    "SELECT n,id,input,substr(answer,1,65536) AS answer FROM single_turn WHERE session=? AND status='succeeded' ORDER BY n DESC LIMIT 96",
  )
    .all(session)
    .reverse();
  if (total <= recent.length) return { rows: recent, skipped: 0 };
  const first = sql(
    "SELECT n,id,input,substr(answer,1,256) AS answer FROM single_turn WHERE session=? AND status='succeeded' ORDER BY n LIMIT 1",
  ).get(session);
  const rows = [first, ...recent];
  return { rows, skipped: total - rows.length };
}

// Extractive summary. Only quote user-authored requests. Saved memory is
// independent, so deleting a memory never re-injects its stored value here.
export function excerpts({ turns, maxBytes }) {
  const budget = maxBytes - 2;
  const size = (s) => Buffer.byteLength(JSON.stringify(s)) - 2;
  const selected = new Map();
  const indexes = [
    0,
    ...Array.from(
      { length: Math.min(8, turns.length) },
      (_, i) => turns.length - i - 1,
    ),
  ];
  let left = budget;
  for (const i of indexes) {
    if (selected.has(i)) continue;
    const available = Math.min(
      left - (selected.size ? 2 : 0),
      Math.max(4, Math.floor(budget / 3)),
    );
    let line = "",
      used = 0;
    for (const c of turns[i].user) {
      const cost = size(c);
      if (used + cost > available) break;
      line += c;
      used += cost;
    }
    if (!line.trim()) continue;
    left -= used + (selected.size ? 2 : 0);
    selected.set(i, line);
  }
  if (!selected.size)
    throw new RangeError("Summary budget cannot fit an excerpt");
  return [...selected.keys()]
    .sort((a, b) => a - b)
    .map((i) => selected.get(i))
    .join("\n");
}

export function fitTokens(prepared, budget, skipped) {
  const { execution, stats } = prepared;
  stats.omittedTurns += skipped;
  if (!budget) return prepared;
  const { limit, reserve = 0, count } = budget;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    !Number.isSafeInteger(reserve) ||
    reserve < 0 ||
    reserve >= limit ||
    typeof count !== "function"
  )
    throw new RangeError("Invalid context token budget");
  for (;;) {
    const used = count(structuredClone(execution));
    if (!Number.isSafeInteger(used) || used < 0)
      throw new RangeError("Invalid token count");
    if (used <= limit - reserve) {
      stats.inputTokens = used;
      stats.reservedTokens = reserve;
      stats.messages = execution.history.length;
      stats.bytes = Buffer.byteLength(JSON.stringify(execution.history));
      return prepared;
    }
    // Keep complete pairs. Prefer the latest exchange over an old excerpt.
    if (stats.summarizedTurns && stats.keptTurns <= 1) {
      execution.history.splice(stats.memories, 1);
      stats.omittedTurns += stats.summarizedTurns;
      stats.summarizedTurns = 0;
    } else if (stats.keptTurns) {
      execution.history.splice(
        stats.memories + Number(stats.summarizedTurns > 0),
        2,
      );
      stats.keptTurns--;
      stats.omittedTurns++;
    } else {
      throw new RangeError("Required input and memory exceed token budget");
    }
  }
}
