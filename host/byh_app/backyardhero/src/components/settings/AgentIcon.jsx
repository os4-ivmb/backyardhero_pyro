import React from "react";
import { MdOutlineSmartToy } from "react-icons/md";
import { SiClaude, SiGooglegemini, SiOpenai } from "react-icons/si";
import { cn } from "@/design";

const icons = {
  codex: [SiOpenai, "text-fg-primary"],
  claudeCode: [SiClaude, "text-[#D97757]"],
  claudeDesktop: [SiClaude, "text-[#D97757]"],
  gemini: [SiGooglegemini, "text-[#4C8DF6]"],
};

// Decorative. The client or connection name is always beside it.
export function AgentIcon({ client }) {
  const [Icon, color] = icons[client] || [MdOutlineSmartToy, "text-fg-secondary"];
  return <Icon aria-hidden className={cn("size-5 shrink-0", color)} />;
}
