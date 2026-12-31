import { policy } from "./rust-policy.mjs";
const admissions = [undefined, "dispatch", "join", "replay", "unavailable", "conflict", "full"];
export function toolAdmission(existing, matches, joinable, cached, tracked = 0) {
    const decision = policy().tool_admit(!!existing, !!matches, !!joinable, !!cached, tracked);
    const action = admissions[decision];
    if (!action)
        throw Error("Invalid tool policy decision");
    return action;
}
export function settleReceipt(row, reconcile, duplicate) {
    return policy().tool_settle(row.status === "pending", row.status === "unknown", reconcile, duplicate);
}
//# sourceMappingURL=tool-policy.mjs.map