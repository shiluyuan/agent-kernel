import { highlight, idSet, normalize } from "./recall.mjs";

// Only bind explicit assignments to the same named field. Never guess that
// a bare "change it" refers to the last decision, or let a question revise it.
const field =
  /^([\p{L}\p{N} _.-]{1,40}?)(?:必须(?:为|是|使用|用)|设为|改为|改成|调整为|更新为|更正为|修正为|统一用|指定为|固定为|默认为|定为)\s*\S/iu;
const common =
  /^([\p{L}\p{N} _.-]{0,24}?(?:编号|代号|单位|币种|语言|日期|时间|格式|模型|版本|主题|颜色|字体|预算|上限|负责人|标准|口径|名称|目标|技术栈))\s*(?:为|是|用|使用|采用|[:=])\s*\S/iu;

function key(text) {
  return text.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

// English updates deliberately target a small set of explicit labels. Do
// not treat arbitrary prose ("I changed my mind") as a field assignment.
const englishLabel =
  /^(?:(?:release|project|build|acceptance|report|output|delivery|default|target) )?(?:id|code|name|version|format|date|deadline|budget|limit|language|unit|currency|model|owner|theme|color|font|timezone|time zone)$/u;

function englishOperation(value) {
  const close = /^(?:withdraw|revoke|forget|remove) (?:the )?(.+)$/u.exec(
    value,
  );
  if (close && englishLabel.test(close[1]))
    return { key: "field:" + close[1], close: true };
  const assignment =
    /^(?:set|change|update|switch) (?:the )?(.+?) to \S/u.exec(value) ??
    /^(?:the )?(.+?)(?:\s*[:=]\s*| is (?:now )?)\S/u.exec(value);
  if (assignment && englishLabel.test(assignment[1]))
    return { key: "field:" + assignment[1], category: "decision" };
}

export function isContextCorrection(text) {
  return /改为|改成|调整为|更新为|更正为|修正为|更正[:：]|修正[:：]|\b(?:correct(?:ion)?\s*:|(?:change|update|switch) .{1,40} to |is now )/iu.test(
    text,
  );
}

function operation(text) {
  if (text.length > 512 || /[？?]$/u.test(text)) return;
  const value = key(text)
    .replace(/[。.!;]+$/u, "")
    .replace(/^(?:[-*+]|\d{1,3}[.)、])\s+/u, "")
    .replace(/^(?:更正|修正|纠正|correction)\s*:\s*/u, "")
    .replace(/^please /u, "")
    .replace(
      /^(?:请|记住|最终决定|决定|最终确认|确定|以后|今后|最终|现在)[,: ]*/u,
      "",
    )
    .replace(/^(?:把|将)/u, "");
  const todo =
    /^(待办|下一步|已完成|完成待办|取消待办|todo|done|cancel todo)\s*:\s*(.+)$/u.exec(
      value,
    );
  if (todo)
    return {
      key: "todo:" + todo[2],
      close: !["待办", "下一步", "todo"].includes(todo[1]),
      category: "todo",
    };
  if (/^[a-z]/u.test(value)) {
    const op = englishOperation(value);
    if (op) return op;
  }
  const cancel =
    /^(?:撤回|取消|作废|忘记)(?:之前的|关于)?[: ]*([\p{L}\p{N} _.-]{1,40}?)(?:的要求|的约定|的限制)?$/u.exec(
      value,
    );
  if (cancel) return { key: "field:" + key(cancel[1]), close: true };
  if (/^(?:如果|假如|是否|能否|可以|不|不要|禁止|取消|撤回)/u.test(value))
    return;
  const assignment = field.exec(value) ?? common.exec(value);
  if (assignment)
    return { key: "field:" + key(assignment[1]), category: "decision" };
}

// Keep evidence under its original source ID, so exclusions, authorization,
// message links and later deletion continue to apply to the whole message.
function sentences(data) {
  const parts = [];
  // Preserve code samples and quoted lines in the original history, but
  // never turn statements inside them into decisions or withdrawals.
  let fence,
    quoted = false;
  const boundary = /[。！？!?；;\r\n]+|\.(?=\s|$)|$/gu;
  let start = 0;
  for (const match of data.text.matchAll(boundary)) {
    const end = match.index + match[0].length;
    const offset = start;
    const raw = data.text.slice(start, end);
    const lineStart = offset === 0 || /[\r\n]/u.test(data.text[offset - 1]);
    if (
      lineStart &&
      /^\s*\d{1,3}\.$/u.test(raw) &&
      /[ \t]/u.test(data.text[end] ?? "")
    )
      continue;
    start = end;
    const text = raw.trim();
    if (!text) continue;
    if (lineStart) {
      quoted = text.startsWith(">");
      const delimiter = /^(\x60{3,}|~{3,})/u.exec(text)?.[1];
      if (delimiter && !fence) {
        fence = delimiter;
        continue;
      }
      if (fence && delimiter?.startsWith(fence)) {
        fence = undefined;
        continue;
      }
    }
    if (fence || quoted) continue;
    const op = operation(text);
    const category =
      op?.close || /[？?]$/u.test(text)
        ? undefined
        : (op?.category ?? highlight({ ...data, text })?.entry.category);
    if (op || category) parts.push({ offset, end, text, category, op });
  }
  return parts;
}

function projected(text, parts) {
  const pieces = [];
  let start = 0;
  for (const part of parts) {
    if (!part.obsolete) continue;
    pieces.push(text.slice(start, part.offset));
    start = part.end;
  }
  return pieces.join("") + text.slice(start);
}

function balance(entries, max) {
  if (!max) return [];
  if (entries.length <= max || max < 4) return entries.slice(-max);
  // Reserve a floor for each category. Use the rest for the newest sources
  // across all categories. A single busy topic cannot displace every other one.
  const keep = new Set();
  const count = Math.max(1, Math.floor(max / 8));
  for (const category of ["decision", "todo", "preference"]) {
    const items = entries.filter((item) => item.category === category);
    for (const item of items.slice(0, count)) keep.add(item);
  }
  // Also protect recent corrections when they arrive midway through a long
  // conversation. Leave at least one place for the newest non-correction.
  if (max >= 8)
    for (const item of entries
      .filter((e) => isContextCorrection(e.text))
      .slice(-count))
      keep.add(item);
  for (let i = entries.length - 1; i >= 0 && keep.size < max; i--)
    keep.add(entries[i]);
  return entries.filter((item) => keep.has(item));
}

export function summarizeUserContext({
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
  const input = [
    ...normalize(previous ?? []).filter((row) => !replaced.has(row.data.id)),
    ...rows,
  ];
  const active = new Map();
  const messages = [];
  for (const { data } of input) {
    if (data.kind !== "user" || (allowed && !allowed.has(data.id))) continue;
    const parts = sentences(data);
    for (const part of parts) {
      const { op, category, text } = part;
      if (!op && !category) continue;
      const id = op?.key ?? "text:" + text;
      const old = active.get(id);
      if (old) {
        old.category = undefined;
        if (op) old.obsolete = true;
      }
      if (op?.close) active.delete(id);
      else active.set(id, part);
    }
    messages.push({ data, parts });
  }
  const entries = [],
    edits = [];
  for (const { data, parts } of messages) {
    if (replaced.has(data.id) && parts.some((part) => part.obsolete))
      edits.push({
        id: data.id,
        text: projected(data.text, parts).trim(),
      });
    const kept = parts.filter((part) => part.category);
    if (!kept.length) continue;
    const category = ["decision", "todo", "preference"].find((kind) =>
      kept.some((part) => part.category === kind),
    );
    entries.push({
      ...data,
      text: kept.map((part) => part.text).join("\n"),
      category,
    });
  }
  return { highlights: balance(entries, maxItems), edits };
}

// Durable hosts can replace one clause at a time without a history window.
// Use the same parser as summarizeUserContext, including closures and
// in-message changes. Keys can contain private text and are scoped by the host.
export function userContextChanges({ sources, authorizedIds }) {
  const allowed = authorizedIds === undefined ? null : idSet(authorizedIds);
  const changes = [];
  for (const { data } of normalize(sources)) {
    if (data.kind !== "user" || (allowed && !allowed.has(data.id))) continue;
    for (const { op, text, offset, end, category } of sentences(data)) {
      const key = op?.key ?? "text:" + text;
      if (op?.close) {
        changes.push({ id: data.id, key, action: "remove" });
        continue;
      }
      const start = offset + data.text.slice(offset, end).indexOf(text);
      changes.push({
        id: data.id,
        key,
        action: "set",
        category,
        start,
        end: start + text.length,
      });
    }
  }
  return changes;
}
