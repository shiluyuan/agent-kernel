import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openPreferenceStore,
  createPreferenceHandler,
  PreferenceConflict,
} from "../bindings/host/dist/preferences.mjs";
test("separate connections, restart, stale writes, validation, history and tenant isolation", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pref-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const open = () =>
    openPreferenceStore({
      path: join(dir, "prefs.db"),
      validate: (v) => !v.bad,
    });
  const a = open(),
    b = open(),
    key = { org: "alpha", subject: "u", scope: "user" };
  a.commit(key, 0, { value: { n: 1 } });
  assert.throws(
    () => b.commit(key, 0, { value: { n: 2 } }),
    PreferenceConflict,
  );
  assert.throws(() => b.commit(key, 1, { value: { bad: true } }), TypeError);
  b.commit(key, 1, { value: { n: 3 } });
  a.close();
  b.close();
  const c = open();
  assert.deepEqual(c.commit(key, 2, { rollback: 1 }), {
    revision: 3,
    value: { n: 1 },
  });
  assert.equal(c.read(key, 2).value.n, 3);
  for (const patch of [{ org: "beta" }, { subject: "x" }, { scope: "agent" }])
    assert.equal(c.read({ ...key, ...patch }).revision, 0);
  assert.equal(c.commit(key, 3, { rollback: 0 }).revision, 4);
  c.close();
});
test("HTTP authorization, required preconditions and conditional reads", async (t) => {
  const store = openPreferenceStore({ path: ":memory:", validate: () => true });
  t.after(() => store.close());
  const handler = createPreferenceHandler({
    store,
    authorize: (_, scope) =>
      scope === "user" ? { org: "o", subject: "user1" } : null,
  });
  const call = (method, headers = {}, body, scope = "user") =>
    handler(
      new Request("https://example.test/p?scope=" + scope, {
        method,
        headers: { "content-type": "application/json", ...headers },
        body,
      }),
    );
  assert.equal((await call("GET", {}, undefined, "product")).status, 403);
  const data = JSON.stringify({ value: { n: 3 } }),
    match = { "if-match": '"0"' };
  assert.equal((await call("PUT", {}, data)).status, 428);
  assert.equal(
    (await call("PUT", match, JSON.stringify({ subject: "admin", value: {} })))
      .status,
    400,
  );
  assert.equal((await call("PUT", match, data)).status, 200);
  assert.equal((await call("PUT", match, data)).status, 412);
  assert.equal((await call("GET", { "if-none-match": '"1"' })).status, 304);
  assert.equal((await call("GET")).headers.get("etag"), '"1"');
});
