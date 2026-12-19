import React from "react";
import Image from "next/image";
import { BASE_PATH } from "@/util/clientEnv";
import { FaCircleXmark } from "react-icons/fa6";
import { cn } from "@/design";
import ModeBadge from "./ModeBadge";

// Top navigation strip. Tabs stay visible across operational modes; the
// danger state is communicated through the mode badge + armed rail, not by
// hiding navigation out from under the operator.
//
// Size the tabs to the space left by the mode badge and account controls.
// Keep labels visible as the bar contracts so it doesn't widen the main pane.
export default function TopBar({
  tabs,
  currentTab,
  onTabChange,
  mode,
  rightSlot,
}) {
  const visibleTabs = tabs.filter((t) => {
    if (t.hidden) return false;
    return true;
  });

  return (
    <div className="flex items-stretch h-12 px-2 gap-2 select-none">
      <a
        href="/"
        className="flex items-center lg:px-2 shrink-0"
        aria-label="Backyard Hero home"
      >
        <span className="relative h-12 w-20 lg:w-28 overflow-hidden shrink-0 flex items-center justify-center">
          <Image
            src={BASE_PATH + "/BYHLOGOv1.png"}
            alt=""
            width={156}
            height={78}
            className="h-16 w-36 max-w-none object-contain lg:scale-125"
            style={{
              filter: "invert(1) brightness(1.08)",
            }}
          />
        </span>
      </a>

      <div className="self-center">
        <ModeBadge mode={mode} size="md" />
      </div>

      <nav className="flex items-stretch flex-1 min-w-0 lg:ml-2 [container-type:inline-size]" role="tablist">
        {visibleTabs.map((tab) => {
          const active = tab.key === currentTab;
          return (
            <button
              key={tab.key}
              role="tab"
              aria-selected={active}
              onClick={() => onTabChange(tab.key)}
              className={cn(
                "relative inline-flex items-center gap-2 px-3 h-full text-sm font-medium transition-colors",
                "border-b-2 [@container(max-width:560px)]:px-1.5 [@container(max-width:480px)]:text-xs",
                active
                  ? "text-fg-primary border-accent"
                  : "text-fg-muted border-transparent hover:text-fg-secondary"
              )}
            >
              <span className="text-base [@container(max-width:720px)]:hidden">{tab.icon}</span>
              <span>{tab.label}</span>
              {tab.badge ? (
                <span className="ml-1 px-1.5 py-0.5 text-2xs rounded-sm bg-accent-muted text-accent-fg">
                  {tab.badge}
                </span>
              ) : null}
              {tab.errorBadge ? (
                <FaCircleXmark
                  className="ml-1 text-danger-fg text-sm shrink-0"
                  title={
                    typeof tab.errorBadge === "string"
                      ? tab.errorBadge
                      : "Verification errors"
                  }
                  aria-label="verification errors"
                />
              ) : null}
            </button>
          );
        })}
      </nav>

      {rightSlot ? (
        <div className="flex items-center lg:gap-2 lg:pr-2 shrink-0">{rightSlot}</div>
      ) : null}
    </div>
  );
}
