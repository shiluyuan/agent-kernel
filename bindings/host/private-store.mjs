import { DatabaseSync } from "node:sqlite";
import { decide } from "./rust-policy.mjs";
// Synchronous SQLite only. The kernel supplies fixed, parameterized SQL,
// never caller-provided statements. Every argument and every row stays local.
export function privateStore(filename, name, options = {}) {
    const { schema, get, run, all, ...rules } = decide("workspace", name, null);
    const db = new DatabaseSync(filename, options);
    const commands = {};
    try {
        db.exec(schema);
        for (const [mode, statements] of Object.entries({ get, run, all }))
            for (const [key, source] of Object.entries(statements ?? {})) {
                const stmt = db.prepare(source);
                commands[key] = stmt[mode].bind(stmt);
            }
    }
    catch (error) {
        db.close();
        throw error;
    }
    function atomic(fn) {
        const nested = db.isTransaction && name === "records";
        db.exec(nested ? "SAVEPOINT agent_stage" : "BEGIN IMMEDIATE");
        try {
            const result = fn();
            db.exec(nested ? "RELEASE agent_stage" : "COMMIT");
            return result;
        }
        catch (error) {
            db.exec(nested ? "ROLLBACK TO agent_stage; RELEASE agent_stage" : "ROLLBACK");
            throw error;
        }
    }
    return { db, atomic, commands, rules };
}
//# sourceMappingURL=private-store.mjs.map