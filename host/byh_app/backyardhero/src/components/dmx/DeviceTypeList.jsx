import React, { useEffect, useMemo, useState } from "react";

import { Button, Card, TBody, TD, TH, THead, TR, Table, cn } from "@/design";
import { asyncAlert, asyncConfirm } from "@/components/common/AsyncPrompt";
import useAppStore from "@/store/useAppStore";
import { kindLabel, typeName } from "@/util/dmx";
import DeviceTypeFlow from "./DeviceTypeFlow";

/** The library entry a link from the cloud site asks for: ?light=<id>. */
export const linkedLight = () => (typeof window === "undefined" ? null
  : new URLSearchParams(window.location.search).get("light"));

/** The DMX tab of the Inventory page, on a desk and on a phone. */
export default function DeviceTypeList({ mobile = false }) {
  const { dmxTypes, deleteDmxType, receivers } = useAppStore();
  const [flow, setFlow] = useState(null); // see DeviceTypeFlow
  useEffect(() => {
    const light = linkedLight();
    if (!light) return;
    setFlow({ light });
    // Once only, not again on every visit to the tab.
    const url = new URL(window.location.href);
    url.searchParams.delete("light");
    window.history.replaceState(window.history.state, "", url);
  }, []);

  const types = useMemo(() => Object.values(dmxTypes || {})
    .sort((a, b) => typeName(a).localeCompare(typeName(b))), [dmxTypes]);
  const usedBy = (id) => Object.entries(receivers || {})
    .filter(([, r]) => r.fixtures?.some((f) => f.type === id)).map(([rx]) => rx);

  const remove = async (type) => {
    const used = usedBy(type.id);
    if (used.length) {
      await asyncAlert(`${typeName(type)} is set up on ${used.join(", ")}. Remove those lights on the Receivers page first.`);
      return;
    }
    if (!(await asyncConfirm({
      message: `Delete ${typeName(type)}? Shows that use it keep their own copy.`, destructive: true,
    }))) return;
    try {
      await deleteDmxType(type.id);
    } catch (err) {
      await asyncAlert(err?.response?.data?.error || "The device type could not be deleted.");
    }
  };

  const empty = (
    <Card padding="lg" className="text-center text-sm text-fg-muted">
      No device types yet. Import your light from the library, or add it from the channel table in its manual.
    </Card>
  );
  const modes = (t) => t.modes.map((m) => m.name).join(", ");

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-fg-muted">Each kind of light you own, with what its channels do.</p>
        <div className={cn("flex gap-2", mobile && "w-full [&>*]:flex-1")}>
          <Button size={mobile ? "md" : "sm"} onClick={() => setFlow({ library: true })}>Import from library</Button>
          <Button size={mobile ? "md" : "sm"} variant="primary" onClick={() => setFlow({ type: null })}>Add device type</Button>
        </div>
      </div>
      {!types.length ? empty : mobile ? types.map((t) => (
        <div key={t.id} className="flex items-center rounded-md border border-border-subtle bg-surface-1">
          <button type="button" onClick={() => setFlow({ type: t })} className="min-w-0 flex-1 p-3 text-left active:bg-surface-2">
            <span className="block break-words font-medium text-fg-primary">{typeName(t)}</span>
            <span className="block break-words text-xs text-fg-muted">{kindLabel(t.kind)}, {modes(t)}</span>
            {usedBy(t.id).length ? <span className="block text-xs text-fg-secondary">On {usedBy(t.id).join(", ")}</span> : null}
          </button>
          <Button size="md" variant="ghost" onClick={() => remove(t)}>Delete</Button>
        </div>
      )) : (
        <Table>
          <THead><TH>Device type</TH><TH>Kind</TH><TH>Modes</TH><TH>On receivers</TH><TH /></THead>
          <TBody>
            {types.map((t) => (
              <TR key={t.id} onClick={() => setFlow({ type: t })} className="cursor-pointer">
                <TD className="font-medium text-fg-primary">{typeName(t)}</TD>
                <TD className="text-fg-secondary">{kindLabel(t.kind)}</TD>
                <TD className="text-fg-secondary">{modes(t)}</TD>
                <TD className="text-fg-secondary">{usedBy(t.id).join(", ") || "—"}</TD>
                <TD className="text-right">
                  <Button size="xs" variant="ghost" onClick={(e) => { e.stopPropagation(); remove(t); }}>Delete</Button>
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}
      <DeviceTypeFlow start={flow} onClose={() => setFlow(null)} />
    </>
  );
}
