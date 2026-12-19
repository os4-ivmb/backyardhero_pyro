import { useState } from "react";
import { Button } from "@/design";
import { parseMetadata } from "@/util/segments";
import { isSingleShot } from "@/util/singleShot";
import { saveSectionCuts } from "@/util/simulation/effects";
import { shareLibraryItem } from "@/util/showImport/catalog";
import { asyncConfirm, asyncAlert } from "@/components/common/AsyncPrompt";

export function changeInventoryType(item, type, defaults) {
  if (isSingleShot(item.type) && isSingleShot(type)) return { ...item, type };
  const { manufacturer, simulation3d } = parseMetadata(item.metadata);
  const next = { ...defaults, type, id: item.id, metadata: manufacturer ? { manufacturer } : null };
  if (isSingleShot(type) || isSingleShot(item.type)) {
    // Preserve the item-level details when reclassifying an existing product.
    // Pack entries and cake sections belong to their original type.
    // An explicit object prevents the store from restoring old pack metadata.
    next.metadata ??= {};
    for (const key of ["name", "available_ct", "unit_cost", "image", "youtube_link", "youtube_link_start_sec", "source"]) {
      if (item[key] != null) next[key] = item[key];
    }
    if (type === "AERIAL_SHELL" || item.type === "AERIAL_SHELL") next.lift_delay = item.lift_delay ?? "";
    if (simulation3d) next.metadata.simulation3d = simulation3d;
  }
  return next;
}

export function ManufacturerField({ item, setItem, inputClass, labelClass }) {
  const metadata = parseMetadata(item.metadata);
  return (
    <label className="block">
      <span className={labelClass}>Manufacturer (optional)</span>
      <input className={inputClass} maxLength={160} value={metadata.manufacturer ?? ""}
        onChange={event => {
          const next = { ...metadata };
          if (event.target.value) next.manufacturer = event.target.value;
          else delete next.manufacturer;
          setItem({ ...item, metadata: next });
        }} />
    </label>
  );
}

export function ShareItem({ item }) {
  const [sharing, setSharing] = useState(false);
  const share = async () => {
    if (!await asyncConfirm({
      title: "Share with the Pyro Library?",
      message: "Share the current details for “" + item.name + "”? The public index shows its name, type, manufacturer and media availability. Members can copy duration, single-shot lift delay, YouTube link and start time, sections and saved 3D visuals. Your Discord name or “Mystery user” will appear. Stock, cost and images stay private. This does not save local edits.",
      okLabel: "Share item",
    })) return;
    setSharing(true);
    try {
      const result = await shareLibraryItem({ ...item, metadata: saveSectionCuts(item) });
      await asyncAlert(result.created ? "Shared with the Pyro Library. Hosts will see it after the next index update." :
        "You already shared this version of the item.");
    } catch (error) {
      await asyncAlert(error.message || "Could not share this item.");
    } finally { setSharing(false); }
  };
  return <Button type="button" variant="outline" size="sm" disabled={sharing} onClick={share}>
    {sharing ? "Sharing…" : "Share to Pyro Library"}
  </Button>;
}
