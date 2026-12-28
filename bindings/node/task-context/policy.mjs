import { policy } from "../rust-policy.mjs";

// Only numeric evidence goes into Wasm. Finish reading host objects before
// writing shared memory. Growth during planning can invalidate earlier views.
function input(api, values) {
  const ptr = api.task_rows(values.length);
  new Float64Array(api.memory.buffer, ptr, values.length).set(values);
  return ptr;
}

export function plan(rows, required, remaining) {
  const values = new Float64Array(rows.length * 8);
  for (const [i, row] of rows.entries()) {
    values.set(
      [
        row.kind, row.priority, row.matches, row.cue, row.age,
        row.overhead, row.size, row.minimum,
      ],
      i * 8,
    );
  }
  const api = policy("task");
  const ptr = input(api, values);
  const count = api.task_plan(required, remaining);
  if (count < 0) throw new RangeError("Required context exceeds maxChars");
  const result = new Float64Array(api.memory.buffer, ptr, 1 + count * 2);
  const selected = [];
  for (let i = 0; i < count; i++) {
    selected.push({ row: rows[result[1 + i * 2]], reserved: result[2 + i * 2] });
  }
  return { selected, remaining: result[0], share: api.task_share };
}

export const categories = ["decision", "todo", "preference"];

export function balance(entries, max, correction) {
  if (!max || !entries.length) return [];
  if (entries.length <= max) return entries;
  const values = new Float64Array(entries.length * 2);
  for (const [i, entry] of entries.entries()) {
    values[i * 2] = categories.indexOf(entry.category);
    values[i * 2 + 1] = Number(correction(entry.text));
  }
  const api = policy("task");
  const ptr = input(api, values);
  const count = api.task_balance(max);
  return Array.from(
    new Float64Array(api.memory.buffer, ptr, count),
    (index) => entries[index],
  );
}
