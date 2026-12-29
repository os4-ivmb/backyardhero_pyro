import React, { useEffect, useMemo, useState } from "react";

import { Button, Card, Field, Section, selectClass } from "@/design";
import { asyncAlert, asyncConfirm } from "@/components/common/AsyncPrompt";
import useAppStore from "@/store/useAppStore";
import useStateFields from "@/store/useStateFields";
import { colorName, dmxEntries, findGroup, fixtureIndex, isDmxItem, itemPlace, lightOf, lookItems, mixColor, placeLooks } from "@/util/dmx";
import { groupItemsIntoSteps, isManualSequenceShow, showConfigOf } from "@/util/showConfig";
import LookDialog from "./LookDialog";

const clock = (sec) => {
  const v = Math.max(0, Number(sec) || 0);
  return `${String(Math.floor(v / 60)).padStart(2, "0")}:${(v % 60).toFixed(1).padStart(4, "0")}`;
};

function LookRow({ look, when, light, labels, lights, disabled, onEdit, onRemove }) {
  const colors = (look.dmx?.groups || []).filter((g) => findGroup(light, g.group)?.type === "color");
  return (
    <div className="flex items-center rounded-md border border-border-subtle bg-surface-1">
      <button type="button" disabled={disabled} onClick={onEdit} className="flex min-w-0 flex-1 items-center gap-3 p-3 text-left active:bg-surface-2">
        {when ? <span className="num shrink-0 text-sm text-fg-secondary">{when}</span> : null}
        <span className="min-w-0 flex-1">
          <span className="block break-words font-medium text-fg-primary">{look.name}</span>
          <span className={`block break-words text-xs ${light ? "text-fg-muted" : "text-danger-fg"}`}>
            {light ? itemPlace(look, labels, lights) : "This light is no longer in the show"}, {Number(look.duration || 0).toFixed(2)} s
          </span>
        </span>
        {colors.map((g) => (
          <span key={g.group} role="img" aria-label={colorName(g.value)} className="h-5 w-5 shrink-0 rounded-full border border-border"
            style={{ backgroundColor: mixColor(g.value) }} />
        ))}
      </button>
      <Button size="md" variant="ghost" disabled={disabled} aria-label={`Delete ${look.name}`} onClick={onRemove}>Delete</Button>
    </div>
  );
}

/** The staged show's looks, for a screen too small for the show builder. */
export default function ShowLooks() {
  const { stagedShow, saveConsoleSettings, savingConsoleSettings, fetchDmxTypes } = useAppStore();
  const loaded = !!useStateFields(["fw_state.show_loaded"]).fw_state?.show_loaded;
  const [dialog, setDialog] = useState(null); // { item } to edit, or { item: null }
  const [step, setStep] = useState("");
  const { id, items, showReceivers } = stagedShow || {};
  const receivers = useMemo(() => dmxEntries(showReceivers).map((e) => ({ id: e.id, label: e.label || e.id, fixtures: e.fixtures || [] })), [showReceivers]);
  const lights = useMemo(() => fixtureIndex(showReceivers), [showReceivers]);
  const labels = useMemo(() => Object.fromEntries(receivers.map((r) => [r.id, r.label])), [receivers]);
  const hasLights = receivers.length > 0;
  useEffect(() => { if (hasLights) fetchDmxTypes(); }, [hasLights, fetchDmxTypes]);

  const manual = isManualSequenceShow(stagedShow);
  const steps = useMemo(() => (manual ? groupItemsIntoSteps(showConfigOf(stagedShow).steps, items || []) : []), [manual, stagedShow, items]);
  const numberOf = (stepId) => steps.find((s) => s.id === String(stepId))?.number;
  const target = steps.find((s) => s.id === step) || steps[0];

  if (!id) return <Section title="Looks"><Card padding="md" className="text-sm text-fg-secondary">Stage a show on the Console to see its looks here.</Card></Section>;
  if (!hasLights) {
    return (
      <Section title="Looks">
        <Card padding="md" className="text-sm text-fg-secondary">
          {stagedShow.name} has no DMX receiver. Add one in the show builder on a tablet or laptop first.
        </Card>
      </Section>
    );
  }

  const change = async (changeItems) => {
    try { await saveConsoleSettings(id, { changeItems }); }
    catch (err) { await asyncAlert(err.message || "The show could not be saved."); }
  };
  const save = (made, edited) => change((rows) => placeLooks(rows,
    manual && !edited ? made.map((m) => ({ ...m, stepId: target.id })) : made, edited));
  const remove = async (look) => {
    if (!(await asyncConfirm({ message: `Remove "${look.name}" from the show?`, destructive: true }))) return;
    await change((rows) => rows.filter((r) => !(isDmxItem(r) && r.id === look.id)));
  };
  const looks = lookItems(items);
  const groups = manual
    ? steps.map((s) => ({ key: s.id, title: `Step ${s.number}`, looks: lookItems(s.items) })).filter((g) => g.looks.length)
    : [{ key: "all", looks: [...looks].sort((a, b) => a.startTime - b.startTime) }];
  const disabled = loaded || savingConsoleSettings;
  // A new look starts with its step, or where the show's last look ends.
  const nextStart = Number(target?.items[0]?.startTime) || Math.max(0, ...looks.map((l) => Number(l.startTime) + Number(l.duration)));

  return (
    <Section title="Looks" description={`The lights in ${stagedShow.name}.`}>
      <div className="flex flex-col gap-2">
        {loaded ? <p className="text-sm text-warn-fg">A show is loaded. Unload it to change looks.</p> : null}
        {!looks.length ? <Card padding="md" className="text-center text-sm text-fg-muted">No looks yet.</Card> : null}
        {groups.map((group) => (
          <React.Fragment key={group.key}>
            {group.title ? <h4 className="mt-2 text-sm font-semibold text-fg-secondary">{group.title}</h4> : null}
            {group.looks.map((look) => (
              <LookRow key={look.id} look={look} when={manual ? null : clock(look.startTime)} light={lightOf(look, lights)}
                {...{ labels, lights, disabled }} onEdit={() => setDialog({ item: look })} onRemove={() => remove(look)} />
            ))}
          </React.Fragment>
        ))}
        {manual && !target ? <p className="text-sm text-fg-secondary">This show has no steps yet. Add the first one in the show builder.</p> : (
          <div className="mt-2 flex items-end gap-2">
            {manual ? (
              <Field label="Add to" className="flex-1">
                <select className={selectClass} value={target.id} onChange={(e) => setStep(e.target.value)}>
                  {steps.map((s) => <option key={s.id} value={s.id}>Step {s.number}</option>)}
                </select>
              </Field>
            ) : null}
            <Button variant="primary" size={manual ? "md" : "lg"} className="flex-1" disabled={disabled} onClick={() => setDialog({ item: null })}>Add look</Button>
          </div>
        )}
      </div>
      <LookDialog isOpen={!!dialog} onClose={() => setDialog(null)} onSave={save} receivers={receivers} audioTracks={stagedShow.audioTracks}
        editItem={dialog?.item || null} startTime={dialog?.item ? dialog.item.startTime : nextStart}
        stepLabel={manual ? `step ${(dialog?.item ? numberOf(dialog.item.stepId) : target?.number) ?? "?"}` : null} />
    </Section>
  );
}
