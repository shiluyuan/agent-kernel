function freeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const nested of Object.values(value)) freeze(nested);
  return Object.freeze(value);
}

/** Build a product-neutral inventory without launching a process or tool. */
export function createCapabilityRegistry(client) {
  if (!client || typeof client.catalog !== "function")
    throw new TypeError("A Kernel client with catalog() is required");
  return Object.freeze({
    async inventory({ policyRef, workspaceRef, backend, agentRef, botRef, includePrompts = false }) {
      const catalog = await client.catalog(policyRef, workspaceRef);
      let extensions;
      if (backend !== undefined) {
        if (typeof client.listExtensions !== "function")
          throw new TypeError("Kernel client does not support extension inventory");
        extensions = await client.listExtensions({
          policyRef,
          workspaceRef,
          backend,
          ...(agentRef === undefined ? {} : { agentRef }),
          ...(botRef === undefined ? {} : { botRef }),
          includePrompts,
        });
      }
      return freeze({
        catalogVersion: catalog.catalogVersion ?? 1,
        extensionRevision: extensions?.revision,
        runtimes: catalog.backends ?? [],
        tools: catalog.tools ?? [],
        mcpServers: catalog.mcpServers ?? [],
        skills: catalog.skills ?? [],
        extensions: extensions?.items ?? [],
        ...(extensions?.botDefaults === undefined ? {} : { botDefaults: extensions.botDefaults }),
      });
    },
    async check({
      policyRef, workspaceRef, backend, agentRef, botRef,
      requiredCapabilities = [], tools = [], skills = [], extensions = [],
    }) {
      const inventory = await this.inventory({ policyRef, workspaceRef, backend, agentRef, botRef });
      const runtime = inventory.runtimes.find(
        (entry) => entry.backend === backend &&
          (agentRef === undefined ? entry.agentRef === undefined : entry.agentRef === agentRef),
      );
      const errors = [];
      if (!runtime || runtime.available !== true) errors.push("runtime_unavailable");
      for (const capability of requiredCapabilities)
        if (!runtime?.capabilities?.includes(capability)) errors.push(`capability_unavailable:${capability}`);
      for (const name of tools) {
        const tool = inventory.tools.find((entry) => entry.name === name);
        if (!tool) errors.push(`tool_unknown:${name}`);
        else if (!runtime?.capabilities?.includes(tool.requiredCapability)) errors.push(`tool_unavailable:${name}`);
      }
      for (const name of skills) {
        if (!inventory.skills.some((entry) => entry.name === name)) errors.push(`skill_unknown:${name}`);
        else if (!runtime?.capabilities?.includes("skills")) errors.push(`skill_unavailable:${name}`);
      }
      for (const id of extensions) {
        const extension = inventory.extensions.find((entry) => entry.id === id);
        if (!extension) errors.push(`extension_unknown:${id}`);
        else if (extension.available !== true) errors.push(`extension_unavailable:${id}`);
      }
      return freeze({ ok: errors.length === 0, errors, inventory });
    },
  });
}
