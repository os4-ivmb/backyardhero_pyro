import React, { useEffect, useMemo, useState } from "react";
import { FiX } from "react-icons/fi";

import { Button, IconButton, cn, inputClass } from "@/design";
import useAppStore from "@/store/useAppStore";
import useStateFields from "@/store/useStateFields";
import {
  DMX_BASE_UPDATE, DMX_STATES, addressProblem, dmxBoardStatus, faultTexts, fixtureChannels, identifyLook, resolveFixtures,
  savedFixture, sortedFixtures, typeName,
} from "@/util/dmx";
import { sendDmx } from "@/util/dmxCommand";
import FixtureDialog from "./FixtureDialog";

function BoardStatus({ detected, dmx, baseSupported }) {
  if (detected === null) return null;
  if (!detected) return <p className="text-sm text-warn-fg">No DMX board is reported.</p>;
  if (baseSupported === false) return <p className="text-sm text-warn-fg">DMX detected. {DMX_BASE_UPDATE}</p>;
  if (!dmx) return <p className="text-sm text-fg-secondary">DMX detected. Waiting for live status from the base.</p>;
  return (
    <div className="flex flex-col gap-1 text-sm">
      <p className="text-fg-secondary">
        Sending <span className="num text-fg-primary">{dmx.fps}</span> frames a second. {DMX_STATES[dmx.state] || "Unknown state"}.
      </p>
      {faultTexts(dmx.fault).map((text) => <p key={text} className="text-danger-fg">{text}</p>)}
    </div>
  );
}

/** A DMX receiver's lights on the Receivers page. `fixtures` is the saved
 *  list, with any edits not saved yet, and `onChange` gets the next one. */
export default function ReceiverLights({ id, label, receiver, fixtures, online, editMode, onChange,
  emptyHint = " Unlock the page to add some.", dialogLayer = 0 }) {
  const { dmxTypes, fetchDmxTypes } = useAppStore();
  const baseSupported = useStateFields(["fw_state.dmx.supported"]).fw_state?.dmx?.supported;
  const { detected, telemetry } = dmxBoardStatus(online ? receiver : null, baseSupported);
  const [dialog, setDialog] = useState(null); // { fixture } or { fixture: null }
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { if (!dmxTypes) fetchDmxTypes(); }, [dmxTypes, fetchDmxTypes]);

  const lights = useMemo(() => resolveFixtures(fixtures, dmxTypes), [fixtures, dmxTypes]);
  // Sorting while an address is typed would move the field away.
  const shown = editMode ? lights : sortedFixtures(lights);

  const identify = async (light) => {
    setBusy(light.id);
    setError(null);
    setError(await sendDmx({ type: "dmx_look", looks: [{ receiver: id, fixture: light, groups: identifyLook(light).groups }] }));
    setBusy(null);
  };
  const store = (fixture) => {
    const next = savedFixture(fixture);
    onChange(fixtures.some((f) => f.id === next.id)
      ? fixtures.map((f) => (f.id === next.id ? next : f)) : [...fixtures, next]);
    setDialog(null);
  };

  return (
    <div className="flex flex-col gap-2">
      <BoardStatus detected={detected} dmx={telemetry} baseSupported={baseSupported} />
      {!shown.length ? <p className="text-sm text-fg-muted">No fixtures yet.{editMode ? "" : emptyHint}</p> : null}
      {shown.map((light) => {
        const count = fixtureChannels(light).length;
        const problem = editMode && light.type ? addressProblem(light.address, count, lights, light.id) : null;
        const canIdentify = telemetry && light.type && identifyLook(light);
        return (
          <div key={light.id} className="rounded border border-border bg-surface-2 px-2.5 py-1.5">
            <div className={cn("flex items-center gap-2", editMode && "max-sm:flex-wrap")}>
              <button type="button" disabled={!editMode} onClick={() => setDialog({ fixture: light })}
                title={editMode ? "Edit this light" : undefined}
                className={cn("min-w-0 flex-1 text-left", editMode && "hover:brightness-125 max-sm:basis-full")}>
                <span className="block truncate text-sm font-semibold text-fg-primary">{light.name}</span>
                <span className={cn("block truncate text-xs max-sm:whitespace-normal", light.type ? "text-fg-muted" : "text-warn-fg")}>
                  {light.type ? `${typeName(light.type)}, ${light.type.mode.name}` : "Device type is missing"}
                </span>
              </button>
              {editMode ? (
                <input type="number" min={1} max={512} value={light.address || ""} aria-label={`Start address of ${light.name}`}
                  className={cn(inputClass, "num !w-16")}
                  onChange={(e) => onChange(fixtures.map((f) => (f.id === light.id ? { ...f, address: Number(e.target.value) } : f)))} />
              ) : <span className="num text-sm text-fg-primary">{light.address}</span>}
              {count > 1 ? <span className="num w-12 shrink-0 text-sm text-fg-muted">to {light.address + count - 1}</span> : null}
              <Button size="xs" className="max-sm:ml-auto" disabled={!canIdentify} loading={busy === light.id} onClick={() => identify(light)}
                title={!online ? "The receiver is not connected" : baseSupported === false ? DMX_BASE_UPDATE
                  : !telemetry ? "No live DMX status" : canIdentify ? "Light it for two seconds" : "This light has no color or level to show"}>
                Identify
              </Button>
              {editMode ? (
                <IconButton size="sm" label={`Remove ${light.name}`} onClick={() => onChange(fixtures.filter((f) => f.id !== light.id))}><FiX /></IconButton>
              ) : null}
            </div>
            {problem ? <p className="mt-1 text-xs text-danger-fg">{problem}</p> : null}
          </div>
        );
      })}
      {error ? <p role="alert" className="text-sm text-danger-fg">{error}</p> : null}
      {editMode ? <Button size="sm" className="self-start" onClick={() => setDialog({ fixture: null })}>+ Add fixture</Button> : null}
      <FixtureDialog isOpen={!!dialog} layer={dialogLayer} receiverLabel={label} fixtures={lights} fixture={dialog?.fixture || null}
        onSave={store} onClose={() => setDialog(null)}
        onRemove={(light) => { onChange(fixtures.filter((f) => f.id !== light.id)); setDialog(null); }} />
    </div>
  );
}
