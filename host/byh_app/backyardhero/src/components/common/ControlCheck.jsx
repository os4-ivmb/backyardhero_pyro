import React from "react";
import { FaTriangleExclamation } from "react-icons/fa6";

import useStateFields from "@/store/useStateFields";
import { controlItems, receiverControls } from "@/util/control";

/** Says when the staged show's control actions cannot run on the connected
 *  hardware, before the show is refused for it. */
export default function ControlCheck({ show }) {
  const { receivers, control } = useStateFields(["fw_state.receivers", "fw_state.control.supported"]).fw_state;
  const items = controlItems(show?.items);
  if (!items.length) return null;
  const old = [...new Set(items.map((item) => item.zone))]
    .filter((zone) => receiverControls(receivers?.[zone]) === false)
    .map((zone) => (show.showReceivers || []).find((e) => e.id === zone)?.label || receivers[zone].label || zone);
  const text = control?.supported === false
    ? "The connected base's firmware does not support control actions, which this show uses. Update the base before loading it."
    : old.length
      ? `This show has control actions on ${old.join(", ")}, whose firmware does not support them. Update ${old.length > 1 ? "them" : "it"} before loading the show.`
      : null;
  if (!text) return null;
  return (
    <div role="status" className="flex items-start gap-2 rounded-md border border-warn/60 bg-warn-bg px-3 py-2 text-sm text-warn-fg">
      <FaTriangleExclamation className="mt-0.5 shrink-0" aria-hidden />
      <span>{text}</span>
    </div>
  );
}
