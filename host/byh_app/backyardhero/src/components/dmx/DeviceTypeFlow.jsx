import React, { useEffect, useState } from "react";

import { asyncAlert } from "@/components/common/AsyncPrompt";
import { fetchDmxLight } from "@/util/dmxLibraryClient";
import DeviceTypeEditor from "./DeviceTypeEditor";
import LightLibrary from "./LightLibrary";

/** Every way to a saved device type. `start` is null when closed, or
 *  { type } to edit one (null for a new one), { library: true } to choose from
 *  the DMX Library, or { light: "<library id>" } to fetch that one. */
export default function DeviceTypeFlow({ start, onClose, onSaved, layer = 0 }) {
  const [picked, setPicked] = useState(null); // { type, tested }
  const light = start?.light;

  useEffect(() => { setPicked(null); }, [start]);
  useEffect(() => {
    if (!light) return undefined;
    let live = true;
    fetchDmxLight(light).then((found) => { if (live) setPicked(found); }, (err) => {
      if (!live) return;
      onClose();
      asyncAlert(err.message);
    });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [light]);

  if (!start) return null;
  if (picked) return <DeviceTypeEditor isOpen type={picked.type} imported={picked} onClose={onClose} onSaved={onSaved} layer={layer} />;
  if (start.library) return <LightLibrary onPick={setPicked} onClose={onClose} layer={layer} />;
  if (light) return null;
  return <DeviceTypeEditor isOpen type={start.type || null} onClose={onClose} onSaved={onSaved} layer={layer} />;
}
