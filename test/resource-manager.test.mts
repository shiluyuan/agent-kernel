import assert from "node:assert/strict";
import test from "node:test";
import { createSessionResourceManager } from "../bindings/node/dist/index.mjs";

test("resource manager pins an immutable snapshot per session", () => {
  const manager = createSessionResourceManager({
    resources: [{ kind: "dataset", ref: "study-42", access: "read_only", revision: "dataset-7" }],
  });
  const first = manager.openSession("session-1");
  const update = manager.update([
    { kind: "dataset", ref: "study-43", access: "read_write", revision: "dataset-8" },
  ], { expectedRevision: first.revision, applyOnNextSession: true });
  const second = manager.openSession("session-2");
  assert.equal(first.resources[0].ref, "study-42");
  assert.equal(manager.getSession("session-1").resources[0].ref, "study-42");
  assert.equal(second.resources[0].ref, "study-43");
  assert.equal(update.applyOnNextSession, true);
  assert.notEqual(first.hash, second.hash);
});

test("resource revisions fence concurrent default updates", () => {
  const manager = createSessionResourceManager();
  const update = manager.update([{ kind: "repository", ref: "ark", access: "read_only" }]);
  assert.throws(
    () => manager.update([], { expectedRevision: update.revision - 1 }),
    /resource_revision_conflict/,
  );
  assert.equal(manager.stats().revision, update.revision);
});

test("staged resources stay out of defaults until explicitly applied", () => {
  const manager = createSessionResourceManager({
    resources: [{ kind: "workspace", ref: "project", access: "read_only" }],
  });
  const staged = manager.update(
    [{ kind: "workspace", ref: "project-next", access: "read_only" }],
    { applyOnNextSession: false },
  );
  const current = manager.openSession("current");
  assert.equal(current.resources[0].ref, "project");
  assert.equal(staged.snapshot.resources[0].ref, "project-next");
  manager.close();
  assert.equal(manager.stats().closed, true);
});

test("resource refs reject paths, URLs, credentials and unknown fields", () => {
  const manager = createSessionResourceManager();
  for (const ref of ["/srv/data", "../study", "file:///tmp/study", "https://example.test/x", "token=secret", "sk-test123"]) {
    assert.throws(
      () => manager.update([{ kind: "file", ref }]),
      /non-secret logical identifier/,
    );
  }
  assert.throws(
    () => manager.update([{ kind: "dataset", ref: "study", path: "/tmp" }]),
    /Unknown session resource field path/,
  );
});

