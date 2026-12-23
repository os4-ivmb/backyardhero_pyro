import React, { useEffect, useMemo, useState } from "react";

import { Button, Field, Modal, inputClass, selectClass } from "@/design";
import useAppStore from "@/store/useAppStore";
import {
  addressProblem, findMode, firstFreeAddress, newId, showCopy, sortedFixtures, spanText, typeName, typeOutdated,
} from "@/util/dmx";
import DeviceTypeFlow from "./DeviceTypeFlow";
import LightPlacement from "./LightPlacement";

const NEW_TYPE = "__new";
const FROM_LIBRARY = "__library";

/** Add or edit one light. `fixtures` are all the lights on the receiver with
 *  their device types filled in, and `takenIds` any other IDs to avoid.
 *  `onSave(fixture, alsoReceiver)`. `placement` adds where it stands in the 3D
 *  preview, which belongs to a show. */
export default function FixtureDialog({
  isOpen, receiverLabel, fixtures = [], fixture = null, address = null,
  offerReceiver = false, placement = false, takenIds = [], onSave, onRemove, onClose, layer = 0,
}) {
  const { dmxTypes, fetchDmxTypes } = useAppStore();
  const [typeId, setTypeId] = useState("");
  const [modeName, setModeName] = useState("");
  const [name, setName] = useState("");
  const [start, setStart] = useState("");
  const [alsoReceiver, setAlsoReceiver] = useState(true);
  const [refresh, setRefresh] = useState(false);
  const [place, setPlace] = useState(undefined);
  const [typeFlow, setTypeFlow] = useState(null); // see DeviceTypeFlow

  useEffect(() => { if (isOpen) fetchDmxTypes(); }, [isOpen, fetchDmxTypes]);
  useEffect(() => {
    if (!isOpen) return;
    setTypeId(fixture?.type?.id ?? fixture?.typeId ?? "");
    setModeName(fixture?.type?.mode?.name ?? fixture?.modeName ?? "");
    setName(fixture?.name ?? "");
    setStart(String(fixture?.address ?? address ?? ""));
    setAlsoReceiver(true);
    setRefresh(false);
    setPlace(fixture?.place);
    setTypeFlow(null);
  }, [isOpen, fixture, address]);

  const types = useMemo(() => {
    const all = { ...dmxTypes };
    // A show's copy stays usable after its device type is deleted.
    if (fixture?.type && !all[fixture.type.id]) {
      all[fixture.type.id] = { ...fixture.type, modes: [fixture.type.mode] };
    }
    return Object.values(all).sort((a, b) => typeName(a).localeCompare(typeName(b)));
  }, [dmxTypes, fixture]);

  const type = types.find((t) => t.id === typeId) || null;
  const mode = findMode(type, modeName);
  const chooseType = (next, keepName = !!name && name !== type?.model) => {
    const nextMode = next.modes[0];
    setTypeId(next.id);
    setModeName(nextMode.name);
    if (!keepName) {
      const taken = new Set(fixtures.filter((f) => f.id !== fixture?.id).map((f) => f.name));
      let label = next.model;
      for (let n = 2; taken.has(label); n += 1) label = `${next.model} ${n}`;
      setName(label);
    }
    if (start === "") setStart(String(firstFreeAddress(nextMode.channels.length, fixtures) ?? ""));
  };

  // The first device type is chosen once the list is in.
  useEffect(() => {
    if (isOpen && !fixture && !typeId && types.length) chooseType(types[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, fixture, typeId, types]);

  const count = mode?.channels.length || 0;
  const at = Number(start);
  const problem = mode && start !== "" ? addressProblem(at, count, fixtures, fixture?.id) : null;
  const twin = problem && fixtures.some((f) => f.id !== fixture?.id && f.address === at
    && f.type?.id === typeId && f.type?.mode?.name === modeName);
  const sameType = fixture?.type && fixture.type.id === typeId && fixture.type.mode.name === modeName;
  const outdated = sameType && typeOutdated(fixture, dmxTypes);

  const nextType = sameType && !refresh ? fixture.type : mode ? showCopy(type, modeName) : null;
  // Unplaced lights stand in a row by address, as the preview draws them.
  const row = sortedFixtures([...fixtures.filter((f) => f.id !== fixture?.id), { id: null, address: at }]);

  const save = () => onSave({
    id: fixture?.id ?? newId("f", [...fixtures.map((f) => f.id), ...takenIds]),
    name: name.trim(),
    address: at,
    type: nextType,
    uid: fixture?.uid ?? null,
    ...(placement && place && { place }),
  }, offerReceiver && alsoReceiver);

  return (
    <>
      <Modal
        isOpen={isOpen} onClose={onClose} layer={layer} dismissOnEscape={!typeFlow}
        eyebrow={receiverLabel} title={fixture ? "Edit fixture" : "Add fixture"}
        footerStart={fixture && onRemove ? <Button variant="ghost" onClick={() => onRemove(fixture)}>Remove</Button> : null}
        footer={<>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={save} disabled={!mode || !name.trim() || start === "" || !!problem}>
            {fixture ? "Save" : "Add fixture"}
          </Button>
        </>}
      >
        <div className="flex flex-col gap-4">
          <Field label="Device type">
            <select className={selectClass} value={typeId}
              onChange={(e) => {
                if (e.target.value === NEW_TYPE) setTypeFlow({ type: null });
                else if (e.target.value === FROM_LIBRARY) setTypeFlow({ library: true });
                else chooseType(types.find((t) => t.id === e.target.value));
              }}>
              {!type ? <option value={typeId} disabled>{typeId ? `${typeId} is no longer in the list` : "Choose…"}</option> : null}
              {types.map((t) => <option key={t.id} value={t.id}>{typeName(t)}</option>)}
              <option value={FROM_LIBRARY}>Import from the DMX Library…</option>
              <option value={NEW_TYPE}>New device type…</option>
            </select>
          </Field>
          {!types.length ? (
            <div className="flex flex-wrap items-center gap-2 text-sm text-fg-secondary">
              <span className="mr-auto">There are no device types yet.</span>
              <Button size="sm" onClick={() => setTypeFlow({ library: true })}>Import from library</Button>
              <Button size="sm" onClick={() => setTypeFlow({ type: null })}>New device type</Button>
            </div>
          ) : null}
          <div className="grid grid-cols-2 gap-3">
            <Field label="Mode" hint="As set on the light.">
              <select className={selectClass} value={modeName} onChange={(e) => setModeName(e.target.value)} disabled={!type}>
                {!mode ? <option value={modeName} disabled>Choose…</option> : null}
                {type?.modes.map((m) => <option key={m.name} value={m.name}>{m.name}</option>)}
              </select>
            </Field>
            <Field label="Name">
              <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
          </div>
          <div className="grid grid-cols-[7rem_1fr] items-end gap-3">
            <Field label="Start address">
              <input type="number" min={1} max={512} className={`${inputClass} num`} value={start}
                onChange={(e) => setStart(e.target.value)} />
            </Field>
            <p className="pb-0.5 text-sm leading-snug" aria-live="polite">
              {problem ? (
                <span className="text-danger-fg">
                  {problem}{twin ? " Two identical lights on one address count as one fixture." : ""}
                </span>
              ) : mode && start !== "" ? (
                <>
                  <span className="block font-medium text-fg-primary">Uses {spanText(at, at + count - 1)}, all free.</span>
                  <span className="text-fg-muted">Set the light itself to {at}.</span>
                </>
              ) : null}
            </p>
          </div>
          {outdated ? (
            <div className="flex items-center justify-between gap-3 rounded border border-warn/40 bg-warn-bg/40 px-3 py-2 text-sm text-warn-fg">
              {refresh ? "The current version will be used when you save." : "This device type has changed since the light was added."}
              {!refresh ? <Button size="sm" onClick={() => setRefresh(true)}>Use the current version</Button> : null}
            </div>
          ) : null}
          {placement && nextType && nextType.kind !== "fogger" ? (
            <LightPlacement key={`${fixture?.id ?? "new"} ${typeId} ${modeName}`} types={dmxTypes}
              fixture={{ ...fixture, address: at, type: nextType }} index={row.findIndex((f) => f.id === null)}
              count={row.length} place={place} onChange={setPlace} />
          ) : null}
          {offerReceiver ? (
            <label className="flex items-center gap-2 text-sm text-fg-secondary">
              <input type="checkbox" checked={alsoReceiver} onChange={(e) => setAlsoReceiver(e.target.checked)} />
              Also save to the receiver
            </label>
          ) : null}
        </div>
      </Modal>
      <DeviceTypeFlow start={typeFlow} layer={layer + 1}
        onClose={() => setTypeFlow(null)} onSaved={(saved) => chooseType(saved, false)} />
    </>
  );
}
