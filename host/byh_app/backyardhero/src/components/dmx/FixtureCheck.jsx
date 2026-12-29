import React, { useEffect } from "react";
import { FaTriangleExclamation } from "react-icons/fa6";

import { Button } from "@/design";
import { asyncAlert } from "@/components/common/AsyncPrompt";
import useAppStore from "@/store/useAppStore";
import useStateFields from "@/store/useStateFields";
import {
  DMX_BASE_UPDATE, addressProblem, fixtureChannels, isDmxEntry, reportsDmx, resolveFixtures, savedFixture, showCopy, typeName,
} from "@/util/dmx";

const typeText = (f) => `${typeName(f.type)}, ${f.type?.mode?.name}`;

/** Everything in which a show's lights and a receiver's differ, as
 *  { key, text, actions: [{ label, problem, run }] }. `changeShow(id, fixtures)`
 *  and `changeReceiver(id, savedFixtures)` apply the fixes. */
function findings({ results, live, types, changeShow, changeReceiver }) {
  const out = [];
  for (const { entry, dbReceiver, fixtureIssues = [], extraFixtures = [] } of results || []) {
    if (!entry?.id || !dbReceiver) continue;
    const name = entry.label || dbReceiver.label || entry.id;
    const has = reportsDmx(live?.[entry.id]);
    if (!isDmxEntry(entry)) {
      if (has) out.push({ key: `${entry.id}-board`, text: `${name}: a DMX board is attached, but this show uses it to fire cues.`, actions: [] });
      continue;
    }
    if (has === false) {
      out.push({ key: `${entry.id}-board`, text: `${name}: no DMX board is reported, but this show uses it for lights.`, actions: [] });
    }
    const saved = dbReceiver.fixtures || [];
    const onReceiver = resolveFixtures(saved, types);
    if (fixtureIssues.some((i) => i.kind === "role")) {
      out.push({
        key: `${entry.id}-role`, text: `${name}: set up as a cue receiver.`,
        actions: [{
          label: "Set it up for these lights", run: () => changeReceiver(entry.id, entry.fixtures.map(savedFixture)),
        }],
      });
      continue;
    }
    const patchShow = (fixture, change) => changeShow(entry.id, entry.fixtures.map((f) => (f.id === fixture.id ? { ...f, ...change } : f)));
    const patchSaved = (other, change) => changeReceiver(entry.id, saved.map((f) => (f.id === other.id ? { ...f, ...change } : f)));
    for (const { kind, fixture, saved: other } of fixtureIssues) {
      const key = `${entry.id}-${fixture.id}-${kind}`;
      const count = fixtureChannels(fixture).length;
      if (kind === "address") {
        out.push({
          key, text: `${name}: ${fixture.name} is at ${fixture.address} in the show and ${other.address} on the receiver.`,
          actions: [
            { label: `Use ${other.address} in the show`, problem: addressProblem(other.address, count, entry.fixtures, fixture.id), run: () => patchShow(fixture, { address: other.address }) },
            { label: `Set receiver to ${fixture.address}`, problem: addressProblem(fixture.address, count, onReceiver, other.id), run: () => patchSaved(other, { address: fixture.address }) },
          ],
        });
      } else if (kind === "type") {
        const type = showCopy(types?.[other.type], other.mode);
        out.push({
          key,
          text: `${name}: ${fixture.name} is a ${typeText(fixture)} in the show and a ${type ? typeText({ type }) : other.type} on the receiver.`,
          actions: [
            ...(type ? [{ label: "Use the receiver's in the show", problem: addressProblem(fixture.address, type.mode.channels.length, entry.fixtures, fixture.id), run: () => patchShow(fixture, { type }) }] : []),
            { label: "Set the receiver to match", problem: addressProblem(other.address, count, onReceiver, other.id), run: () => patchSaved(other, { type: fixture.type.id, mode: fixture.type.mode.name }) },
          ],
        });
      } else {
        const id = saved.some((f) => f.id === fixture.id) ? `${fixture.id}-${Date.now()}` : fixture.id;
        out.push({
          key, text: `${name}: ${fixture.name} is in the show but not on the receiver.`,
          actions: [{
            label: "Add to the receiver", problem: addressProblem(fixture.address, count, onReceiver),
            run: () => changeReceiver(entry.id, [...saved, { ...savedFixture(fixture), id }]),
          }],
        });
      }
    }
    if (extraFixtures.length) {
      out.push({
        key: `${entry.id}-extra`, note: true, actions: [],
        text: `${name}: ${extraFixtures.map((f) => f.name).join(", ")} ${extraFixtures.length === 1 ? "is" : "are"} on the receiver but not in the show, and will be held at rest.`,
      });
    }
  }
  return out;
}

/** The check before loading. It only ever warns: a lighting mistake must not
 *  hold up the cues. */
export default function FixtureCheck({ results, onChangeShow, className = "" }) {
  const { fw_state } = useStateFields(["fw_state.receivers", "fw_state.dmx.supported"]);
  const live = fw_state?.receivers;
  const { dmxTypes, fetchDmxTypes, updateReceiver } = useAppStore();
  const any = (results || []).some((r) => isDmxEntry(r.entry));
  useEffect(() => { if (any && !dmxTypes) fetchDmxTypes(); }, [any, dmxTypes, fetchDmxTypes]);

  const attempt = async (work, fallback) => {
    try {
      await work();
    } catch (err) {
      await asyncAlert(err?.response?.data?.error || err?.message || fallback);
    }
  };
  const list = findings({
    results, live, types: dmxTypes,
    changeShow: (id, fixtures) => attempt(() => onChangeShow(id, fixtures), "The show could not be saved."),
    changeReceiver: (id, fixtures) => attempt(() => updateReceiver(id, { fixtures }), "The receiver could not be saved."),
  });
  if (any && fw_state?.dmx?.supported === false) {
    list.unshift({ key: "dmx-base", text: DMX_BASE_UPDATE, actions: [] });
  }
  if (!list.length) return null;
  const warnings = list.filter((f) => !f.note);
  return (
    <div className={`flex flex-col gap-2 rounded-sm border px-3 py-2 text-sm ${warnings.length ? "border-warn/50 bg-warn-bg/40" : "border-border-subtle bg-surface-1"} ${className}`}>
      {warnings.length ? (
        <div className="flex items-center gap-2 font-semibold text-warn-fg">
          <FaTriangleExclamation className="shrink-0" aria-hidden />
          {warnings.length} thing{warnings.length === 1 ? "" : "s"} to check on the lights
        </div>
      ) : null}
      {list.map((f) => (
        <div key={f.key} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
          <span className={f.note ? "text-fg-muted" : "text-fg-primary"}>{f.text}</span>
          {f.actions.length ? (
            <span className="flex flex-wrap gap-2">
              {f.actions.map((a) => (
                <Button key={a.label} size="xs" onClick={a.run} disabled={!!a.problem} title={a.problem || undefined}>{a.label}</Button>
              ))}
            </span>
          ) : null}
        </div>
      ))}
    </div>
  );
}
