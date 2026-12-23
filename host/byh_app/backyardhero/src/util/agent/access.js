// Off until the operator turns it on in Settings. Stored with the other
// operator settings in systemcfg.user.json.
export const agentAccess = (config) => config?.system?.agent_access === true;

export const withAgentAccess = (config, on) => ({
  ...config, system: { ...config?.system, agent_access: on },
});
