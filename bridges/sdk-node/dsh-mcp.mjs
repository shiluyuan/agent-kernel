// Present only the tools selected by the Rust policy to the DSH plugin.
import { Client, SSEClientTransport, StreamableHTTPClientTransport, } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
export async function connectMcp(config) {
    const clients = new Map();
    const bindings = new Map(config.tools.map((t) => [t.name, t]));
    const close = () => Promise.allSettled([...clients.values()].map((c) => c.close()));
    try {
        for (const [name, server] of Object.entries(config.mcpServers)) {
            const client = new Client({ name: "agent-kernel", version: "1" });
            clients.set(name, client);
            const opts = {
                requestInit: { headers: server.headers, redirect: "error" },
            };
            const transport = server.type === "http"
                ? new StreamableHTTPClientTransport(new URL(server.url), opts)
                : server.type === "sse"
                    ? new SSEClientTransport(new URL(server.url), opts)
                    : new StdioClientTransport({
                        ...server,
                        cwd: config.cwd,
                        stderr: "ignore",
                        maxBufferSize: 2097152,
                    });
            await client.connect(transport);
            const remaining = new Set(config.tools.filter((t) => t.server === name).map((t) => t.name));
            const cursors = new Set();
            let cursor;
            do {
                const page = await client.listTools(cursor ? { cursor } : {});
                for (const tool of page.tools)
                    remaining.delete(tool.name);
                cursor = page.nextCursor;
                if (cursor && (cursors.has(cursor) || cursors.size >= 64))
                    throw Error("Invalid MCP pagination");
                if (cursor)
                    cursors.add(cursor);
            } while (cursor && remaining.size);
            if (remaining.size)
                throw Error("Registered MCP export is missing");
        }
        return {
            close,
            async invoke(name, input) {
                const binding = bindings.get(name);
                if (!binding)
                    throw Error("Unregistered MCP tool");
                const client = clients.get(binding.server);
                if (!client)
                    throw Error("MCP server unavailable");
                const result = await client.callTool({ name, arguments: input });
                if (result.isError)
                    return { status: "failed", error: "MCP tool failed" };
                const content = result.content ?? [];
                return {
                    status: "succeeded",
                    output: result.structuredContent ??
                        (content.length === 1 && content[0].type === "text"
                            ? content[0].text
                            : content),
                };
            },
        };
    }
    catch (e) {
        await close();
        throw e;
    }
}
