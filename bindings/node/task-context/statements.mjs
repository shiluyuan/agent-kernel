// Keep offsets in the original UTF-16 input, including whitespace and
// list markers. Quoted code and questions remain available in raw history.
export function* statements(source) {
  // Preserve code samples and quoted lines in the original history, but
  // never turn statements inside them into decisions or withdrawals.
  let fence,
    quoted = false;
  const boundary = /[。！？!?；;\r\n]+|\.(?=\s|$)|$/gu;
  let start = 0;
  for (const match of source.matchAll(boundary)) {
    const end = match.index + match[0].length;
    const offset = start;
    const raw = source.slice(start, end);
    const lineStart = offset === 0 || /[\r\n]/u.test(source[offset - 1]);
    if (
      lineStart &&
      /^\s*\d{1,3}\.$/u.test(raw) &&
      /[ \t]/u.test(source[end] ?? "")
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
    // Inspect the entire punctuation run before recognizing a field, a
    // withdrawal or a fallback cue. A final ! must never hide a preceding ?.
    if (fence || quoted || /[?？]/u.test(match[0])) continue;
    yield { offset, end, text };
  }
}
