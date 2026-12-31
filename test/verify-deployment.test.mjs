import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  stat,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { sendTextResponse } from "./fixtures/responses-stream.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = join(root, "examples/verify-deployment.mjs");
const binary = resolve(
  process.env.KERNEL_BIN ?? join(root, "target/debug/agent-kernel"),
);

async function run(env, args) {
  const {
    stdout,
    stderr,
    code = 0,
  } = await promisify(execFile)(process.execPath, [cli, ...args], {
    env,
    timeout: budget + 15000,
  }).catch((error) => error);
  assert.doesNotMatch(
    stdout + stderr,
    /CHECK-|external-test-model|private-|loopback-responses/,
  );
  return { code, stdout, stderr };
}

test("missing config, ambiguous mode and invalid budgets never start a worker", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "private-config-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const env = {
    KERNEL_BIN: binary,
    KERNEL_MODEL: "external-test-model",
    KERNEL_FIXTURE_CONFIG: cli,
  };
  const args = [
    "--backend",
    "dsh",
    "--rounds",
    "1",
    "--duration-ms",
    "5000",
    "--report",
    join(dir, "private-unused"),
  ];
  for (const extra of [
    ["--live"],
    [],
    ["--live", "--fixture"],
    ["--fixture", "--resume"],
    ["--fixture", "--rounds", "1e9"],
    ["--fixture", "--concurrency", "9"],
    ["--fixture", "--duration-ms", "86400001"],
  ]) {
    const { code, stderr } = await run(env, [...args, ...extra]);
    assert.equal(code, 2);
    assert.equal(JSON.parse(stderr).status, "not_tested");
  }
  const liveOnly = {
    KERNEL_LIVE_CONFIG: cli,
    KERNEL_MODEL: env.KERNEL_MODEL,
    KERNEL_BIN: binary,
  };
  assert.equal((await run(liveOnly, [...args, "--fixture"])).code, 2);
});

// Only loopback traffic. Increase this explicitly for a pre-deployment stress run.
const pairs = Number(process.env.KERNEL_FIXTURE_PAIRS ?? "1");
assert.ok(Number.isInteger(pairs) && pairs >= 1 && pairs <= 100);
const budget = Math.max(90000, pairs * 15000);
test(
  "real worker and DSH recover a code only from history on loopback",
  { timeout: budget + 180000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "private-deployment-"));
    t.after(() => rm(dir, { force: true, recursive: true }));
    const requests = [];
    let wrong = false,
      hang = false;
    const server = createServer(async (req, res) => {
      if (req.url !== "/v1/responses") {
        res.setHeader("content-type", "application/json");
        return res.end('{"input_tokens":5}');
      }
      let bytes = "";
      for await (const chunk of req) bytes += chunk;
      const { model, input } = JSON.parse(bytes);
      const codes = new Set(JSON.stringify(input).match(/CHECK-[a-f0-9-]+/g) ?? []);
      const [token] = codes;
      const lastAssistant = input.findLastIndex((item) => item.role === "assistant");
      requests.push({
        token,
        model,
        repeat: JSON.stringify(input).includes("from my previous turn"),
        uniqueCodes: codes.size,
        lastAssistant,
        // A provider can append environment notes after the user's actual prompt.
        currentHasCode: JSON.stringify(input.slice(lastAssistant + 1)).includes("CHECK-"),
      });
      if (hang) return;
      sendTextResponse(
        res,
        model,
        wrong || !token ? "private-error" : token,
        requests.length,
      );
    });
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    const home = join(dir, "home"),
      dsh = join(dir, "dsh");
    await mkdir(home);
    await mkdir(dsh);
    const config = join(dir, "private-config.json");
    await writeFile(
      config,
      JSON.stringify({
        workspaces: { project: dir },
        policies: {
          default: {
            backends: ["dsh"],
            workspaces: ["project"],
            capabilities: ["stream", "native-resume"],
          },
        },
        backends: {
          dsh: {
            command: process.execPath,
            args: [join(root, "bridges/sdk-node/dist/bridge.mjs")],
            env: {
              HOME: home,
              DSH_HOME: dsh,
              NO_PROXY: "127.0.0.1,localhost",
              PATH: dirname(process.execPath) + ":/usr/bin:/bin",
              DSH_OPENAI_BASE_URL:
                "http://127.0.0.1:" + server.address().port + "/v1",
              DSH_OPENAI_API_KEY: "loopback-responses",
            },
          },
        },
        timeoutSeconds: 65,
      }),
    );
    const env = {
      KERNEL_MODEL: "external-test-model",
      KERNEL_BIN: binary,
      KERNEL_FIXTURE_CONFIG: config,
      TMPDIR: tmpdir(),
    };
    const report = join(dir, "private-report.json");
    const args = [
      "--fixture",
      "--resume",
      "--backend",
      "dsh",
      "--rounds",
      String(2 * pairs),
      "--concurrency",
      String(Math.min(2, pairs)),
      "--duration-ms",
      String(budget),
      "--report",
      report,
    ];
    const ok = await run(env, args);
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    assert.equal(await readFile(report, "utf8"), ok.stdout);
    assert.equal((await stat(report)).mode & 0o777, 0o600);
    const result = JSON.parse(ok.stdout);
    assert.equal(result.mode, "fixture");
    const count = 2 * pairs;
    assert.equal(result.passed, count);
    assert.equal(result.cleanupConfirmed, count);
    assert.equal(result.resumed, pairs);
    assert.equal(requests.length, count);
    const tokens = new Set(requests.map((r) => r.token));
    assert.equal(tokens.size, pairs);
    for (const token of tokens) {
      assert.ok(token);
      const group = requests.filter((r) => r.token === token);
      assert.deepEqual(group.map((r) => r.repeat), [false, true]);
      assert.equal(group[0].lastAssistant, -1);
      assert.ok(group[1].lastAssistant >= 0);
      assert.deepEqual(group.map((r) => r.currentHasCode), [true, false]);
      assert.ok(group.every((r) => r.uniqueCodes === 1 && r.model === env.KERNEL_MODEL));
    }
    assert.equal((await run(env, args)).code, 2);
    assert.equal(await readFile(report, "utf8"), ok.stdout);
    wrong = true;
    const fail = await run(env, [
      "--fixture", "--backend", "dsh", "--rounds", "2",
      "--duration-ms", "90000", "--report", report + ".failed",
    ]);
    assert.equal(fail.code, 1, fail.stdout + fail.stderr);
    const failure = JSON.parse(fail.stdout);
    assert.equal(failure.failure, "answer");
    assert.equal(failure.attempted, 1);
    assert.equal(failure.passed, 0);
    assert.equal(requests.length, count + 1);
    wrong = false;
    const parallel = await run(env, [
      "--fixture",
      "--backend",
      "dsh",
      "--rounds",
      "2",
      "--concurrency",
      "2",
      "--duration-ms",
      "90000",
      "--report",
      report + ".parallel",
    ]);
    assert.equal(parallel.code, 0, parallel.stdout + parallel.stderr);
    assert.equal(JSON.parse(parallel.stdout).passed, 2);
    assert.equal(requests.length, count + 3);
    assert.notEqual(requests.at(-2).token, requests.at(-1).token);
    hang = true;
    const timeout = await run(env, [
      "--fixture",
      "--backend",
      "dsh",
      "--rounds",
      "2",
      "--duration-ms",
      "3500",
      "--report",
      report + ".deadline",
    ]);
    assert.equal(timeout.code, 1, timeout.stdout + timeout.stderr);
    const stopped = JSON.parse(timeout.stdout);
    assert.equal(stopped.failure, "deadline");
    assert.ok(stopped.attempted <= 1);
    assert.equal(stopped.passed, 0);
    assert.ok(requests.length <= count + 4);
  },
);
