import SimulationSettings from "@/components/settings/SimulationSettings";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  MdOutlineSettingsRemote,
  MdOutlineBugReport,
  MdOutlineRocketLaunch,
  MdOutlineRouter,
  MdOutlineWifi,
  MdUsb,
  MdStorage,
  MdOutlineCloudSync,
  MdOutlineSmartToy,
} from "react-icons/md";
import { Section, Card, CardHeader, cn } from "@/design";
import useAppStore from "@/store/useAppStore";

import BrightnessSlider from "./BrightnessSlider";
import TransmitRepetitionCount from "./TransmitRepetitionCount";
import TxConfig from "./TxConfig";
import RebootDonglePanel from "./RebootDonglePanel";
import DaemonSettings from "./DaemonSettings";
import DebugModeToggle from "./DebugModeToggle";
import GpioOverridePanel from "./GpioOverridePanel";
import ProtocolConfig from "./ProtocolConfig";
import RFScanPanel from "./RFScanPanel";
import RfTracePanel from "./RfTracePanel";
import FlashSection from "./FlashSection";
import ReceiverConfigSettings from "./ReceiverConfigSettings";
import RadioPowerSettings from "./RadioPowerSettings";
import HostAudioSettings from "./HostAudioSettings";
import DefaultLocationSettings from "./DefaultLocationSettings";
import AccessPointSettings from "./AccessPointSettings";
import UpdateSettings from "./UpdateSettings";
import DataSettings from "./DataSettings";
import CloudSyncPanel from "./CloudSyncPanel";
import HubUpload from "./HubUpload";
import AgentSettings from "./AgentSettings";
import VersionFooter from "./VersionFooter";

// The rail and content pane share the same list of available sections.
const TABS = [
  {
    key: "dongle", label: "Base", icon: <MdOutlineSettingsRemote />, Panel: DongleTab,
    description: "Brightness, USB or wireless hub connection, retransmit count, debug mode.",
  },
  {
    key: "receivers", label: "Receivers", icon: <MdOutlineRouter />, Panel: ReceiversTab,
    description: "Fleet-wide receiver runtime knobs (fire pulse width, radio power, etc.).",
  },
  {
    key: "flash", label: "Flash", icon: <MdUsb />, Panel: FlashSection,
    description: "Install receiver firmware over USB, update over the air, or update the base.",
    visible: (_, caps) => caps?.hardware === true,
  },
  {
    key: "network", label: "Network", icon: <MdOutlineWifi />, Panel: NetworkTab,
    description: "WiFi access point + system update.",
    visible: (host) => !!host?.is_raspberry_pi,
  },
  {
    key: "data", label: "Data", icon: <MdStorage />, Panel: DataTab,
    description: "Export or import your Backyard Hero database.",
  },
  {
    key: "cloud", label: "Cloud", icon: <MdOutlineCloudSync />, Panel: CloudTab,
    description: "Push to your cloud editor, or share your inventory with the contributor hub.",
  },
  {
    key: "agents", label: "AI agents", icon: <MdOutlineSmartToy />, Panel: AgentsTab,
    description: "Let Claude, Codex or Gemini search inventory, propose changes and draft shows for review.",
    visible: (_, caps) => caps?.hardware === true,
  },
  {
    key: "debug", label: "Debug", icon: <MdOutlineBugReport />, Panel: DebugTab,
    description: "Spectrum diagnostics, RF trace logs and daemon timing.",
  },
  {
    key: "show", label: "Show config", icon: <MdOutlineRocketLaunch />, Panel: ShowTab,
    description: "Audio output, 3D previews, pre-fire safety checks and default show location.",
  },
];

function SettingCard({ title, eyebrow, className, children }) {
  return (
    <Card padding="md" className={cn("flex flex-col", className)}>
      {title || eyebrow ? (
        <CardHeader title={title} eyebrow={eyebrow} />
      ) : null}
      {children}
    </Card>
  );
}

// Move focus without unmounting a form until the user presses Enter or Space.
function handleTabKeyDown(event) {
  const tabs = event.currentTarget.querySelectorAll('[role="tab"]');
  const index = Array.from(tabs).indexOf(event.target);
  let next;
  switch (event.key) {
    case "ArrowDown": next = (index + 1) % tabs.length; break;
    case "ArrowUp": next = (index + tabs.length - 1) % tabs.length; break;
    case "Home": next = 0; break;
    case "End": next = tabs.length - 1; break;
    default: return;
  }
  event.preventDefault();
  tabs[next].focus();
}

export default function SettingsPanel() {
  const [tab, setTab] = useState(() => useAppStore.getState().settingsTab ?? "dongle");
  const contentRef = useRef(null);
  const host = useAppStore((s) => s.systemConfig?.host);
  const caps = useAppStore((s) => s.systemConfig?.caps);

  // Host-specific sections stay hidden until the system config is available.
  const visibleTabs = TABS.filter((t) => !t.visible || t.visible(host, caps));
  const activeTab = visibleTabs.find((t) => t.key === tab) ?? visibleTabs[0];
  const { Panel } = activeTab;

  // Another screen can ask for a section once.
  useEffect(() => { useAppStore.setState({ settingsTab: null }); }, []);

  // Keep the fallback selected if host capabilities change again.
  useEffect(() => {
    if (tab !== activeTab.key) setTab(activeTab.key);
  }, [activeTab, tab]);

  useLayoutEffect(() => {
    contentRef.current.scrollTop = 0;
  }, [activeTab.key]);

  return (
    <div className="flex h-full">
      <nav
        aria-label="Settings"
        className="w-44 lg:w-56 shrink-0 overflow-y-auto border-r border-border-subtle bg-surface-1 px-3 py-6"
      >
        <h1 className="px-3 mb-4 text-xl font-semibold tracking-tight">Settings</h1>
        <div
          role="tablist"
          aria-label="Settings sections"
          aria-orientation="vertical"
          onKeyDown={handleTabKeyDown}
          className="flex flex-col gap-1"
        >
          {visibleTabs.map((t) => {
            const active = t === activeTab;
            return (
              <button
                key={t.key}
                type="button"
                id={`settings-tab-${t.key}`}
                role="tab"
                aria-controls="settings-panel"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                onClick={() => setTab(t.key)}
                className={cn(
                  "flex items-center gap-3 rounded-md px-3 py-2.5 text-left text-sm transition-colors",
                  active
                    ? "bg-surface-3 text-fg-primary font-semibold"
                    : "text-fg-secondary hover:bg-surface-2 hover:text-fg-primary"
                )}
              >
                <span aria-hidden className="text-lg shrink-0">{t.icon}</span>
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      <div
        ref={contentRef}
        id="settings-panel"
        role="tabpanel"
        aria-labelledby={`settings-tab-${activeTab.key}`}
        tabIndex={0}
        className="flex-1 min-w-0 overflow-y-auto [scrollbar-gutter:stable]"
      >
        <Section
          title={activeTab.label}
          description={activeTab.description}
          className="max-w-5xl mx-auto px-6 lg:px-8 py-6"
        >
          <Panel />
          <VersionFooter />
        </Section>
      </div>
    </div>
  );
}

function NetworkTab() {
  return (
    <div className="grid grid-cols-1 gap-4">
      <SettingCard
        title="WiFi access point"
        eyebrow="On-board hotspot"
      >
        <AccessPointSettings />
      </SettingCard>

      <SettingCard
        title="System update"
        eyebrow="GitHub + Docker Hub"
      >
        <UpdateSettings />
      </SettingCard>
    </div>
  );
}

function ReceiversTab() {
  return (
    <div className="grid grid-cols-1 gap-4">
      <SettingCard
        title="Receiver runtime config"
        eyebrow="Broadcast to all"
      >
        <ReceiverConfigSettings />
      </SettingCard>
      <SettingCard
        title="Radio power"
        eyebrow="Base and receivers"
      >
        <RadioPowerSettings />
      </SettingCard>
    </div>
  );
}

function DataTab() {
  return (
    <div className="grid grid-cols-1 gap-4">
      <SettingCard title="Backup and transfer" eyebrow="Database">
        <DataSettings />
      </SettingCard>
    </div>
  );
}

function CloudTab() {
  return (
    <div className="grid grid-cols-1 gap-4">
      <SettingCard title="Cloud sync" eyebrow="Push to cloud editor">
        <CloudSyncPanel />
      </SettingCard>
      <SettingCard title="Contributor hub" eyebrow="Share with everyone">
        <HubUpload />
      </SettingCard>
    </div>
  );
}

function AgentsTab() {
  return (
    <div className="grid grid-cols-1 gap-4">
      <SettingCard title="Agent access" eyebrow="This computer">
        <AgentSettings />
      </SettingCard>
    </div>
  );
}

function DongleTab() {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <SettingCard title="Indicator LEDs" eyebrow="Display">
        <BrightnessSlider />
      </SettingCard>

      <SettingCard title="Bilusocn repeats" eyebrow="433 MHz">
        <TransmitRepetitionCount />
      </SettingCard>

      <SettingCard
        title="Connection"
        eyebrow="USB or hub"
        className="lg:col-span-2"
      >
        <TxConfig />
      </SettingCard>

      <SettingCard
        title="Power"
        eyebrow="Reboot"
        className="lg:col-span-2"
      >
        <RebootDonglePanel />
      </SettingCard>

      <SettingCard
        title="Diagnostics"
        eyebrow="Logging"
        className="lg:col-span-2"
      >
        <DebugModeToggle />
      </SettingCard>

      <SettingCard
        title="Switch input overrides"
        eyebrow="Bench / service"
        className="lg:col-span-2"
      >
        <GpioOverridePanel />
      </SettingCard>
    </div>
  );
}

function DebugTab() {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <SettingCard
        title="RF spectrum scan"
        eyebrow="Channel diagnostics"
      >
        <RFScanPanel />
      </SettingCard>

      <SettingCard
        title="Daemon timing"
        eyebrow="Network heartbeat"
      >
        <DaemonSettings />
      </SettingCard>

      <SettingCard
        title="RF trace"
        eyebrow="Live link log"
        className="lg:col-span-2"
      >
        <RfTracePanel />
      </SettingCard>
    </div>
  );
}

function ShowTab() {
  // Host-device audio playback is a local-deployment capability (the box
  // streams bytes from its own fs audio store + plays through its own
  // output); it's meaningless in the cloud profile, so hide it there.
  const isCloud = useAppStore((s) => s.systemConfig?.caps?.profile) === "cloud";
  return (
    <div className="grid grid-cols-1 gap-4">
      {!isCloud ? (
        <SettingCard title="Show audio output" eyebrow="This device">
          <HostAudioSettings />
        </SettingCard>
      ) : null}

      <SettingCard title="3D simulation" eyebrow="Show preview">
        <SimulationSettings />
      </SettingCard>
      <SettingCard title="Pre-fire safety" eyebrow="Per-protocol checks">
        <ProtocolConfig />
      </SettingCard>

      <SettingCard
        title="Default show location"
        eyebrow="Builder map starting view"
      >
        <DefaultLocationSettings />
      </SettingCard>
    </div>
  );
}
