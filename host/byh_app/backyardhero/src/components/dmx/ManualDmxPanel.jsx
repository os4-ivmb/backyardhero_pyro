import React, { useEffect, useMemo, useState } from "react";

import { Button, Card } from "@/design";
import useAppStore from "@/store/useAppStore";
import useStateFields from "@/store/useStateFields";
import { DMX_BASE_UPDATE, dmxBoardStatus, fixtureChannels, lookProblem, resolveFixtures } from "@/util/dmx";
import { sendDmx } from "@/util/dmxCommand";
import LookForm, { blankLook, lightAt, lookTargets } from "./LookForm";

/**
 * Looks by hand, on the lights saved on each receiver, so no show is needed.
 * It can only reach DMX receivers, so it needs none of the firing keys.
 * `live` is fw_state.receivers and `linkDown` is true while the host is stale.
 */
export default function ManualDmxPanel({ live, linkDown, receiverLabels }) {
  const { receivers: saved, fetchReceivers, dmxTypes, fetchDmxTypes } = useAppStore();
  const baseSupported = useStateFields(["fw_state.dmx.supported"]).fw_state?.dmx?.supported;
  const [value, setValue] = useState(null);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { fetchReceivers().catch(() => {}); fetchDmxTypes(); }, [fetchReceivers, fetchDmxTypes]);

  const receivers = useMemo(() => Object.entries(saved || {})
    .filter(([, r]) => r?.enabled !== false && Array.isArray(r?.fixtures))
    .map(([id, r]) => ({ id, label: receiverLabels?.get(id) || r.label || id, fixtures: resolveFixtures(r.fixtures, dmxTypes).filter((f) => f.type) })),
  [saved, dmxTypes, receiverLabels]);
  const usable = receivers.some((r) => r.fixtures.length);

  // Start on the first light, and again if the chosen one is removed.
  const fixture = value ? lightAt(receivers, value.zone, value.fixture) : null;
  useEffect(() => { if (usable && !fixture) setValue(blankLook(receivers)); }, [usable, fixture, receivers]);

  const run = async (name, command) => {
    setBusy(name);
    setError(null);
    setError(await sendDmx(command));
    setBusy(null);
  };
  const byReceiver = (targets) => {
    const out = {};
    for (const { zone, fixture: light } of targets) (out[zone] ||= []).push(light);
    return Object.entries(out).map(([receiver, fixtures]) => ({ receiver, fixtures }));
  };

  if (!usable || !value || !fixture) {
    return (
      <Card padding="lg" className="text-center text-sm text-fg-secondary">
        {dmxTypes && !usable
          ? "No lights are set up yet. On the Receivers page, set a receiver to DMX and add its fixtures."
          : "Loading lights…"}
      </Card>
    );
  }

  const problem = lookProblem(value, fixture, { manual: true });
  const targets = lookTargets(receivers, value);
  const board = dmxBoardStatus(live?.[value.zone], baseSupported);
  const label = receivers.find((r) => r.id === value.zone)?.label;
  const everything = receivers.filter((r) => r.fixtures.some((f) => fixtureChannels(f).length) && dmxBoardStatus(live?.[r.id], baseSupported).telemetry);
  const unavailable = linkDown || baseSupported === false;

  return (
    <Card padding="md" className="flex flex-col gap-4">
      <LookForm receivers={receivers} value={value} onChange={setValue} manual />
      {linkDown ? <p className="text-sm text-danger-fg">The connection to the host is down.</p>
        : baseSupported === false ? <p className="text-sm text-warn-fg">{DMX_BASE_UPDATE}</p>
        : !board.detected ? <p className="text-sm text-warn-fg">{label} is not connected, or reports no DMX board.</p>
        : !board.telemetry ? <p className="text-sm text-warn-fg">Waiting for live DMX status from {label}.</p> : null}
      {error ? <p role="alert" className="text-sm text-danger-fg">{error}</p> : null}
      <div className="flex flex-wrap items-center gap-2 border-t border-border-subtle pt-4">
        <Button variant="primary" disabled={unavailable || !!problem} title={problem || undefined} loading={busy === "run"}
          onClick={() => run("run", {
            type: "dmx_look", looks: targets.map((t) => ({ receiver: t.zone, fixture: t.fixture, groups: value.groups })),
          })}>
          Run now
        </Button>
        <Button disabled={unavailable} loading={busy === "release"} title="Put this light back at rest"
          onClick={() => run("release", { type: "dmx_release", targets: byReceiver(targets) })}>
          Release
        </Button>
        <Button className="ml-auto" disabled={unavailable || !everything.length} loading={busy === "off"}
          title="Put every light on connected receivers back at rest. Cue receivers are not affected."
          onClick={() => run("off", {
            type: "dmx_release", targets: everything.map((r) => ({ receiver: r.id, fixtures: r.fixtures })),
          })}>
          All lights off
        </Button>
      </div>
    </Card>
  );
}
