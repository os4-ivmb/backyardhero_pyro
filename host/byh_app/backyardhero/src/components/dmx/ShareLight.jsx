import React, { useState } from "react";

import { Button, Modal } from "@/design";
import { asyncAlert } from "@/components/common/AsyncPrompt";
import { typeName } from "@/util/dmx";
import { shareDmxLight } from "@/util/dmxLibraryClient";

/** Asks before a device type is shared, and whether it was tried for real. */
export default function ShareLight({ type, layer = 1, onClose }) {
  const [tested, setTested] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const share = async () => {
    setBusy(true);
    setError(null);
    try {
      const { created } = await shareDmxLight(type, tested);
      onClose();
      await asyncAlert(created ? "Shared with the DMX Library. Other hosts will find it after they next refresh the library."
        : "This exact device type is already in the library.");
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <Modal isOpen onClose={onClose} layer={layer} size="md" title="Share with the DMX Library?"
      footerStart={error ? <p role="alert" className="text-sm text-danger-fg">{error}</p> : null}
      footer={<>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" loading={busy} disabled={tested === null} onClick={share}>Share device type</Button>
      </>}>
      <div className="flex flex-col gap-4 text-sm text-fg-secondary">
        <p>
          Anyone with a cloud account can copy {typeName(type)}: its channels, resting values and groups. Your Discord
          name or “Mystery user” is shown. Your receivers and shows are not shared.
        </p>
        <p>A shared entry cannot be edited. To correct it later, share the corrected version as a new one.</p>
        <fieldset className="flex flex-col gap-2">
          <legend className="pb-2 font-semibold text-fg-primary">Did you test it on a real light?</legend>
          {[[true, "Yes, every group I use does what it says"], [false, "No, I only typed it in or changed it"]].map(([value, label]) => (
            <label key={label} className="flex items-center gap-2">
              <input type="radio" name="tested" checked={tested === value} onChange={() => setTested(value)} />{label}
            </label>
          ))}
        </fieldset>
      </div>
    </Modal>
  );
}
