import React, { useState } from "react";

import { Button, Modal } from "@/design";
import useAppStore from "@/store/useAppStore";
import useStateFields from "@/store/useStateFields";
import { addressProblem, fixtureChannels, reportsDmx, resolveFixtures } from "@/util/dmx";
import ReceiverLights from "./ReceiverLights";

/** A receiver's lights on the phone: a list, and one sheet to edit them all.
 *  On a cue receiver it only shows up once a DMX board is attached. */
export default function ReceiverLightsCard({ id, label, receiver, online }) {
  const { dmxTypes, updateReceiver, fetchReceivers, reloadReceiversOnDaemon } = useAppStore();
  const showLoaded = !!useStateFields(["fw_state.show_loaded"]).fw_state?.show_loaded;
  const [draft, setDraft] = useState(null); // the fixtures being edited
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const isDmx = Array.isArray(receiver.fixtures);
  if (!isDmx && !reportsDmx(receiver)) return null;

  const lights = resolveFixtures(draft, dmxTypes);
  const clash = lights.some((l) => l.type && addressProblem(l.address, fixtureChannels(l).length, lights, l.id));
  const close = () => { setDraft(null); setError(null); };
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await updateReceiver(id, { fixtures: draft });
      await reloadReceiversOnDaemon();
      await fetchReceivers();
      close();
    } catch (err) {
      setError(err?.response?.data?.error || err?.message || "The lights could not be saved.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="eyebrow">DMX fixtures</span>
        <Button size="sm" disabled={showLoaded} onClick={() => setDraft(receiver.fixtures || [])}>
          {isDmx ? "Edit fixtures" : "Set up lights"}
        </Button>
      </div>
      {showLoaded ? <p className="text-xs text-fg-muted">Unload the show to change them.</p> : null}
      {isDmx ? (
        <ReceiverLights id={id} label={label} receiver={receiver} fixtures={receiver.fixtures} online={online}
          editMode={false} emptyHint="" onChange={() => {}} />
      ) : (
        <p className="text-sm text-fg-secondary">A DMX board is attached. Setting up lights makes this a DMX receiver, which fires no cues.</p>
      )}
      {draft ? (
        <Modal isOpen onClose={close} dismissOnBackdrop={false} dismissOnEscape={false} eyebrow={label} title="DMX fixtures"
          footerStart={error || clash ? (
            <p role="alert" className="text-sm text-danger-fg">{error || "Two lights share an address."}</p>
          ) : null}
          footer={<>
            <Button onClick={close}>Cancel</Button>
            <Button variant="primary" loading={saving} disabled={clash} onClick={save}>Save</Button>
          </>}>
          <ReceiverLights id={id} label={label} receiver={receiver} fixtures={draft} online={online}
            editMode onChange={setDraft} dialogLayer={1} />
        </Modal>
      ) : null}
    </div>
  );
}
