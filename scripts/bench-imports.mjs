// Run in a quiet environment with the Node version used in production.
// Each import is timed inside a fresh process. No model, network or worker.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const rounds = Number(process.argv[2] ?? 30);
if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 1000)
  throw RangeError("Pass 1–1000 rounds");
const variants = [
  ["node/index", "host/index"], ["node/client", "host/core"],
  ["node/client"], ["host/core"], ["node/server"],
];
const measure = `
  const before = process.memoryUsage.rss();
  const start = performance.now();
  for (const url of process.argv.slice(1)) await import(url);
  const elapsed = performance.now() - start;
  console.log(JSON.stringify([elapsed, (process.memoryUsage.rss() - before) / 1048576]));
`;
const readings = variants.map(() => []);
for (let round = 0; round < rounds + 2; round++) {
  for (let i = 0; i < variants.length; i++) {
    const j = (round + i) % variants.length;
    const modules = variants[j].map(name => new URL("../bindings/" + name + ".mjs", import.meta.url).href);
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", measure, ...modules], {
      encoding: "utf8", cwd: fileURLToPath(new URL("../", import.meta.url)), timeout: 15000,
    });
    if (result.status !== 0) throw result.error ?? Error(result.stderr);
    if (round >= 2) readings[j].push(JSON.parse(result.stdout));
  }
}
function quantile(rows, field, fraction) {
  const values = rows.map(pair => pair[field]).sort((a, b) => a - b);
  const mid = values.length / 2;
  const value = fraction === 0.5 && Number.isInteger(mid)
    ? (values[mid - 1] + values[mid]) / 2 : values[Math.ceil(values.length * fraction) - 1];
  return Number(value.toFixed(2));
}
for (const [i, rows] of readings.entries()) {
  console.log(JSON.stringify({
    node: process.version, modules: variants[i], rounds,
    medianMs: quantile(rows, 0, 0.5), p95Ms: quantile(rows, 0, 0.95),
    medianRssDeltaMiB: quantile(rows, 1, 0.5),
  }));
}
