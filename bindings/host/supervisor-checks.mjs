import { digest, fail, id } from "./store-values.mjs";
import { coordinates } from "./results-data.mjs";
import { allowed } from "./workspace-validation.mjs";

function list(values, min = 0) {
  if (!Array.isArray(values) || values.length < min || values.length > 64) fail();
  return values;
}
function notes(values, min = 0) {
  return list(values, min).map((x) => id(x));
}
function checkDraft(value) {
  allowed(value, [
    "name",
    "useWhen",
    "parameters",
    "steps",
    "requiredTools",
    "outputs",
    "acceptance",
  ]);
  return {
    name: id(value.name),
    useWhen: id(value.useWhen),
    steps: notes(value.steps, 1),
    parameters: notes(value.parameters ?? []),
    requiredTools: notes(value.requiredTools ?? []),
    outputs: notes(value.outputs, 1),
    acceptance: notes(value.acceptance, 1),
  };
}
export function deliveryChecks({ store, requirements }, guard) {
  const db = store.supervisor;
  async function checkDelivery(s, runId) {
    const input = { sessionId: s.sessionId, runId: id(runId, true) };
    await guard(s, "checkDelivery", input);
    const state = await store.results.delivery(s, { runId });
    const checks = [
      {
        id: "delivery",
        state:
          state.delivery === "complete"
            ? "passed"
            : state.status === "running"
              ? "waiting"
              : "failed",
      },
    ];
    const policy = requirements
      ? await requirements({ ...s }, runId)
      : { revision: "default" };
    if (!policy) fail("DENIED");
    const policyId = id(policy.revision);
    const seen = new Set(["delivery"]);
    const add = (key, status) => {
      if (seen.has(id(key)) || !["waiting", "failed", "passed"].includes(status)) fail();
      seen.add(key);
      checks.push({ id: key, state: status });
    };
    const files = list(policy.files ?? []);
    const versions = files.length ? await store.results.listVersions(s, { runId }) : [];
    for (const rule of files) {
      const ref = coordinates(rule);
      if (rule.mediaType !== undefined) id(rule.mediaType);
      if (
        rule.minBytes !== undefined &&
        (!Number.isSafeInteger(rule.minBytes) || rule.minBytes < 0)
      )
        fail();
      const file = versions.find(
        (v) => v.resourceId === ref.resourceId && v.version === ref.version,
      );
      const valid =
        file &&
        file.bytes >= (rule.minBytes ?? 1) &&
        (!rule.mediaType || file.mediaType === rule.mediaType);
      add(rule.id, valid ? "passed" : state.status === "running" ? "waiting" : "failed");
    }
    for (const rule of list(policy.criteria ?? [])) {
      add(rule.id, rule.state);
    }
    await guard(s, "checkDelivery", input);
    return {
      runId,
      passed: checks.every((c) => c.state === "passed"),
      checks,
      revision: digest([s.ownerId, s.sessionId, runId, policyId, files, checks]),
    };
  }
  async function verified(s, runId) {
    const report = await checkDelivery(s, runId);
    if (!report.passed) fail("CONFLICT");
    return report;
  }
  return {
    checkDelivery,
    async requireDelivery(s, runId) {
      if (requirements) await verified(s, runId);
    },
    async draftSkill(s, p) {
      const proposal = checkDraft(p.proposal);
      const report = await verified(s, p.runId);
      const source = await db.source(s, p.runId);
      await guard(s, "draftSkill", p);
      return db.saveDraft(s, p.clientRequestId, { proposal, source, proof: report.revision });
    },
    readSkillDraft: (s, p) => db.draft(s, p.draftId),
    async reviewSkill(s, p) {
      const item = await db.draft(s, p.draftId);
      if (item.state === "pending" && p.approve) {
        const { source, proof } = item.content;
        const report = await verified(s, source.runId);
        if (
          report.revision !== proof ||
          digest(await db.source(s, source.runId)) !== digest(source)
        )
          fail("CONFLICT");
      }
      await guard(s, "reviewSkill", p);
      return db.review(s, p);
    },
  };
}
