// One allowlist for discovery and execution. A new tool is private until mapped.
export const permissions = {
  inventory: "Read inventory, receivers and device types",
  shows: "Read saved and archived shows",
  drafts: "Propose new shows",
  showEdits: "Propose changes to saved shows",
  changes: "Propose inventory changes",
  dmx: "Propose DMX device definitions",
};

export const clients = {
  codex: "Codex", claudeCode: "Claude Code", claudeDesktop: "Claude Desktop",
  gemini: "Gemini (Antigravity)", other: "Other MCP client",
};

// Draft validation and inventory previews reveal stock, receiver or item data.
export const needsInventory = ["drafts", "showEdits", "changes", "dmx"];

const tools = {
  inventory: ["planning_context", "inventory_search", "inventory_details", "visual_schema", "dmx_search"],
  shows: ["show_search", "show_details"],
  drafts: ["draft_submit"],
  showEdits: ["show_edit_context", "show_edit_propose", "change_status"],
  changes: ["piece_propose", "shell_pack_propose", "stock_propose", "visual_propose", "visual_preview", "change_status"],
  dmx: ["dmx_propose", "change_status"],
};

export function permits(scopes, name) {
  return scopes.some(scope => Object.hasOwn(tools, scope) && tools[scope].includes(name)
    && (!needsInventory.includes(scope) || scopes.includes("inventory")));
}
