import { policy } from "./rust-policy.mjs";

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
  const rules = policy();
  const selected = [];
  let used = 0;
  for (let rank = 0; ; rank++) {
    const i = rules.context_excerpt_index(turns.length, rank);
    if (i < 0) break;
    const available = rules.context_excerpt_bytes(maxBytes, used, selected.length);
    if (!available) break;
    let line = "",
      bytes = 0;
    for (const c of turns[i].user) {
      const cost = Buffer.byteLength(JSON.stringify(c)) - 2;
      if (bytes + cost > available) break;
      line += c;
      bytes += cost;
    }
    if (!line.trim()) continue;
    used += bytes;
    selected.push({ i, line });
  }
  if (!selected.length)
    throw new RangeError("Summary budget cannot fit an excerpt");
  return selected
    .sort((a, b) => a.i - b.i)
    .map(({ line }) => line)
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
    typeof count !== "function"
  )
    throw new RangeError("Invalid context token budget");
  const rules = policy();
  const allowance = rules.context_token_allowance(limit, reserve);
  if (!allowance) throw new RangeError("Invalid context token budget");
  for (;;) {
    const used = count(structuredClone(execution));
    if (!Number.isSafeInteger(used) || used < 0)
      throw new RangeError("Invalid token count");
    const remove = rules.context_token_action(
      allowance,
      used,
      stats.keptTurns,
      stats.summarizedTurns > 0,
    );
    if (remove === 0) {
      stats.inputTokens = used;
      stats.reservedTokens = reserve;
      stats.messages = execution.history.length;
      stats.bytes = Buffer.byteLength(JSON.stringify(execution.history));
      return prepared;
    }
    if (remove === 1) {
      execution.history.splice(stats.memories, remove);
      stats.omittedTurns += stats.summarizedTurns;
      stats.summarizedTurns = 0;
    } else if (remove === 2) {
      execution.history.splice(
        stats.memories + Number(stats.summarizedTurns > 0),
        remove,
      );
      stats.keptTurns--;
      stats.omittedTurns++;
    } else {
      throw new RangeError("Required input and memory exceed token budget");
    }
  }
}
