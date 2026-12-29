import { randomUUID } from "node:crypto";
import { AgentApp, HostError } from "@shiluyuan/agent-kernel-client/managed";

// Run from the repository root. No question means deployment preflight only.
const [deployment, db, input] = process.argv.slice(2);
if (!deployment || !db) throw new Error("Expected DEPLOYMENT DB [QUESTION]");
const app = await AgentApp.builder("examples/apps/gewu", { deployment, db })
  .tool("query_metrics", async (args) => args.metric === "revenue" ? {
    metric: "revenue", baseline: args.scenario === "zero" ? 0 : 100000,
    current: args.scenario === "invalid" ? null : 85000,
    unit: "CNY", ref: "metrics:revenue-" + randomUUID(),
  } : ({
    metric: "demo_visits", count: 42, source: "synthetic", ref: "metrics:daily-42",
  }))
  .tool("lookup_definition", async (args) => args.metric === "revenue" ? {
    metric: "revenue", unit: args.scenario === "mismatch" ? "USD" : "CNY",
    ...(args.scenario === "missing" ? {} : { ref: "definition:revenue-" + randomUUID() }),
  } : ({
    definition: "Synthetic daily visits for the example only", ref: "definition:daily-v1",
  }))
  .hook("confirm_scope", async (event) => {
    const args = event.arguments as { scope?: string } | undefined;
    return { decision: args?.scope === "aggregate" ? "allow" : "deny" };
  })
  .build();

const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
try {
  console.log(await app.check());
  if (input) {
    const run = await app.start("demo", { requestId: randomUUID(), input, signal: stop.signal });
    try {
      for await (const event of run.events()) console.log(event.sequence, event.type);
      const result = await run.result();
      console.log(result.status, result.text);
    } catch (error) {
      if (error instanceof HostError) console.error(error.code, run.runId, error.cursor);
      throw error;
    }
  }
} finally {
  await app.close();
}
