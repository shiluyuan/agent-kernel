import { AgentApp } from "@shiluyuan/agent-kernel-client/managed";

const app = await AgentApp.load("examples/apps/hello");
try {
  const answer = await app.quickstart("概括这份材料");
  console.log(answer.text);
} finally {
  await app.close();
}
