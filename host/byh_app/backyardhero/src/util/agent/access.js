// Display-only mirror for the show picker. Authorization lives in the connection registry.
export const agentAccess = (config) => config?.system?.agent_access === true;

export const withAgentAccess = (config, on) => ({
  ...config, system: { ...config?.system, agent_access: on },
});
