import { decide } from "./rust-policy.mjs";
import { digest, fail, id, number } from "./storage/store-values.mjs";
import { coordinates } from "./results-data.mjs";
import { draft } from "./workspace-validation.mjs";
function list(values) {
    if (!Array.isArray(values) || values.length > 64)
        fail();
    return values;
}
export function deliveryChecks({ store, requirements }, guard) {
    const db = store.supervisor;
    async function checkDelivery(s, runId) {
        const input = { sessionId: s.sessionId, runId: id(runId, true) };
        await guard(s, "checkDelivery", input);
        const state = await store.results.delivery(s, { runId });
        const policy = requirements
            ? await requirements({ ...s }, runId)
            : { revision: "default" };
        if (!policy)
            fail("DENIED");
        const policyId = id(policy.revision);
        const files = list(policy.files ?? []);
        const criteria = list(policy.criteria ?? []);
        const ids = ["delivery", ...files.map(rule => id(rule.id)), ...criteria.map(rule => id(rule.id))];
        if (new Set(ids).size !== ids.length)
            fail();
        const versions = files.length ? await store.results.listVersions(s, { runId }) : [];
        const report = decide("delivery", "checks", {
            running: state.status === "running",
            complete: state.delivery === "complete",
            files: files.map(rule => {
                const ref = coordinates(rule);
                const file = versions.find(v => v.resourceId === ref.resourceId && v.version === ref.version);
                return {
                    bytes: file ? number(file.bytes) : null,
                    minimum: rule.minBytes === undefined ? 1 : number(rule.minBytes),
                    matches: rule.mediaType === undefined || id(rule.mediaType) === file?.mediaType,
                };
            }),
            criteria: criteria.map(({ state }) => ["waiting", "failed", "passed"].includes(state) ? state : null),
        });
        if (!report)
            fail();
        const checks = ids.map((id, i) => ({ id, state: report.states[i] }));
        await guard(s, "checkDelivery", input);
        return {
            runId,
            passed: report.passed,
            checks,
            revision: digest([s.ownerId, s.sessionId, runId, policyId, files, checks]),
        };
    }
    async function verified(s, runId) {
        const report = await checkDelivery(s, runId);
        if (!report.passed)
            fail("CONFLICT");
        return report;
    }
    return {
        checkDelivery,
        async requireDelivery(s, runId) {
            if (requirements)
                await verified(s, runId);
        },
        async draftSkill(s, p) {
            const proposal = draft(p.proposal);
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
                if (report.revision !== proof ||
                    digest(await db.source(s, source.runId)) !== digest(source))
                    fail("CONFLICT");
            }
            await guard(s, "reviewSkill", p);
            return db.review(s, p);
        },
    };
}
//# sourceMappingURL=supervisor-checks.mjs.map