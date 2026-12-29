// Synthetic transports only. No login, SDK, tools, model or network.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [backend, scenario] = process.argv.slice(2);
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const invalid = scenario === "bad-handshake";
const acp = backend.startsWith("acp-");
const v2 = backend === "acp-v2";
const sessionId = "native-1", turnId = "turn-1";
const answer = "观测 OK";
const sent = () => appendFileSync("received", "1");
const done = scenario !== "cancel";
const message = { messageId: "m", role: "assistant", text: answer };
const notice = (method, params) => send({ method, params: { threadId: sessionId, turnId, ...params } });
const update = (update) => send({ jsonrpc: "2.0", method: "session/update", params: {sessionId, update} });

for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  const reply = (result) => send({ ...(acp && {jsonrpc:"2.0"}), id: frame.id, result });
  if (acp) {
    switch (frame.method) {
      case "initialize":
        if (invalid) send({jsonrpc:"2.0", id:frame.id, error:{code:-32000,message:"AUTH_REQUIRED"}});
        else reply(v2 ? { protocolVersion:2, info:{ name:"fixture", version:"1.0" }, capabilities:{session:{}} }
                      : { protocolVersion:1, agentCapabilities:{}, authMethods:[] });
        break;
      case "session/new":
        reply({sessionId});
        break;
      case "session/prompt":
        sent();
        if (v2) {
          reply({messageId:"user-1"});
          update({sessionUpdate:"state_update",state:"running"});
        }
        update({sessionUpdate:"agent_message_chunk",messageId:"m",content:{type:"text",text:answer}});
        if (done) {
          if (v2) update({sessionUpdate:"state_update",state:"idle",stopReason:"end_turn"});
          else reply({stopReason:"end_turn"});
        }
        break;
      case "session/close":
        reply({});
        break;
      default:
        if (frame.id !== undefined) send({jsonrpc:"2.0",id:frame.id,error:{code:-32601,message:"unsupported"}});
    }
  } else if (backend === "codex") {
    switch (frame.method) {
      case "initialize":
        if (invalid) send({id:frame.id,error:{code:-32001,message:"rejected"}});
        else reply({userAgent:"fixture"});
        break;
      case "thread/start":
        reply({thread:{id:sessionId}});
        break;
      case "turn/start":
        sent();
        reply({turn:{id:turnId}});
        notice("turn/completed", {turn:{id:"prior",status:"failed"}});
        notice("item/completed", {item:{type:"agentMessage",id:"m",text:answer}});
        if (done) notice("turn/completed", {turn:{id:turnId,status:"completed"}});
        break;
    }
  } else if (frame.op === "prepare") {
    send({op:"ready",version:invalid ? 99 : 1,sessionId});
  } else if (frame.op === "run") {
    sent();
    send({op:"accepted"});
    send({op:"event",type:"message.completed",data:message});
    if (done) send({op:"end",outcome:"succeeded"});
  }
}
