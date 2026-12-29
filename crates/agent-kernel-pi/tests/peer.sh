#!/bin/sh
# Synthetic Pi JSONL peer. Never invokes a CLI, model, tool or provider.
set -eu
if [ "$1" = --version ]; then
    if [ "$CASE" = old ]; then echo 0.0.1; else echo 1.12.0; fi
    exit
fi
[ "$1" = --mode ] && [ "$2" = rpc ]
case "$*" in *--no-tools*--no-extensions*--no-mcp*--no-skills*--no-prompt-templates*--no-context-files*--no-approve*) ;; *) exit 10;; esac
read_record() {
    IFS= read -r record
    printf '%s\n' "$record" >> commands
    case "$record" in *"$1"*) ;; *) exit 11;; esac
}
read_record initial
echo '{"id":"initial","type":"response","command":"get_state","success":true,"data":{"sessionId":"fixture","isStreaming":false,"isCompacting":false,"pendingMessageCount":0,"messageCount":0}}'
read_record prompt-1
echo private-stderr >&2
case "$CASE" in
    handled|queued)
        printf '{"type":"response","id":"prompt-1","command":"prompt","success":true,"data":{"disposition":"%s"}}\n' "$CASE"
        exit ;;
    wrong)
        echo '{"type":"response","id":"other","command":"prompt","success":true,"data":{"disposition":"started"}}'
        exit ;;
esac
echo '{"type":"agent_start"}'
echo '{"type":"response","command":"prompt","id":"prompt-1","success":true,"data":{"disposition":"started"}}'
case "$CASE" in
    aborted) echo '{"type":"agent_settled","aborted":true}'; exit ;;
    pending) echo '{"type":"tool_execution_start","toolCallId":"a","toolName":"lookup","args":{"secret":"private-argument"}}' ;;
    tool)
        echo '{"type":"tool_execution_start","toolCallId":"a","toolName":"private-tool"}'
        echo '{"type":"tool_execution_end","toolCallId":"a","toolName":"private-tool","isError":false,"durationMs":5}' ;;
    partial) printf '{"type":"agent_se'; exit ;;
    retry)
        echo '{"type":"agent_end","willRetry":true}'
        echo '{"type":"auto_retry_start","errorMessage":"private-provider-error"}'
        echo '{"type":"agent_start"}' ;;
    follow)
        echo '{"type":"agent_end","willRetry":false}'
        echo '{"type":"agent_start"}' ;;
esac
echo '{"type":"message_start","message":{"role":"assistant"}}'
echo '{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"private-thoughts"}}'
echo '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"好"}}'
echo '{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"thinking","thinking":"private-thoughts"},{"type":"text","text":"好的"}]}}'
echo '{"type":"agent_end","willRetry":false}'
if [ "$CASE" = eof ]; then exit; fi
echo '{"type":"agent_settled","aborted":false}'
if [ "$CASE" = pending ]; then exit; fi
read_record settled
if [ "$CASE" = late ]; then echo '{"type":"agent_start"}'; exit; fi
count=2
if [ "$CASE" = empty-history ]; then count=0; fi
printf '{"id":"settled","type":"response","command":"get_state","success":true,"data":{"sessionId":"fixture","isStreaming":false,"isCompacting":false,"pendingMessageCount":0,"messageCount":%s}}\n' "$count"
if [ "$CASE" = after-idle ]; then echo '{"type":"agent_start"}'; fi
