import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  createHandoff,
  HandoffInterrupted,
} from "../bridges/sdk-node/dist/dsh/dsh-handoff.mjs";

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "handoff-"));
  const owners = [];
  t.after(async () => {
    await Promise.all(owners.map((owner) => owner.close()));
    await rm(home, { recursive: true, force: true });
  });
  return {
    home,
    async owner(retire) {
      const owned = await createHandoff(home, retire);
      owners.push(owned);
      return owned;
    },
    pending: () => readdir(join(home, ".agent-kernel", "dsh-v1", "requests")),
  };
}
async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await wait(15);
  }
  assert.fail("handoff did not settle");
}

test("DSH retire requests are scoped to a resident native session", async (t) => {
  const { owner, pending } = await fixture(t);
  let retired = 0,
    otherRetired = 0;
  const old = await owner(() => retired++);
  const sibling = await owner(() => otherRetired++);
  const next = await owner();
  const id = "a/private/session";
  await old.acquire(id);
  await old.acquire(id);
  await sibling.acquire("another");
  let acquired = false;
  const waiting = next.acquire(id).then(() => {
    acquired = true;
  });
  await until(() => retired > 0);
  assert.equal(acquired, false);
  const names = await pending();
  assert.equal(names.length, 1);
  assert.match(names[0], /^[a-f0-9]{64}$/);
  await old.close();
  await waiting;
  assert.equal(retired, 1);
  assert.equal(otherRetired, 0);
  assert.deepEqual(await pending(), []);
});

test("cancelled handoff cannot take a live writer's lock or leave a stale request", async (t) => {
  const { owner, pending } = await fixture(t);
  const old = await owner();
  const next = await owner();
  await old.acquire("live");
  for (let i = 0; i < 2; i++) {
    const controller = new AbortController();
    const waiting = assert.rejects(
      next.acquire("live", controller.signal),
      HandoffInterrupted,
    );
    await until(async () => (await pending()).length === 1);
    controller.abort();
    await waiting;
    assert.deepEqual(await pending(), []);
  }
  await old.close();
  await next.acquire("live");
});

test("kernel releases the DSH handoff lock on abrupt bridge exit", async (t) => {
  const { home, owner, pending } = await fixture(t);
  const url = new URL("../bridges/sdk-node/dist/dsh/dsh-handoff.mjs", import.meta.url);
  const holder = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import {createHandoff} from ${JSON.stringify(url.href)};
    const h=await createHandoff(process.argv[1]);
    await h.acquire("crash");
    console.log("ready");
    setInterval(()=>{},1000);
  `,
      home,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const exit = once(holder, "close");
  t.after(() => holder.kill("SIGKILL"));
  const [msg] = await once(holder.stdout, "data");
  assert.equal(msg.toString().trim(), "ready");
  const next = await owner();
  const waiting = next.acquire("crash");
  await until(async () => (await pending()).length === 1);
  holder.kill("SIGKILL");
  await exit;
  await waiting;
  assert.deepEqual(await pending(), []);
});
