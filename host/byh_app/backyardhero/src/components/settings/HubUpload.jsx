import { useEffect, useRef, useState } from "react";
import { MdCloudUpload } from "react-icons/md";

import { Button, Modal } from "@/design";
import useCloudSyncStore from "@/store/useCloudSyncStore";
import { apiUrl } from "@/util/clientEnv";
import { planHubUpload, runHubUpload } from "@/util/hubUpload";

const count = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const listClass = "max-h-48 overflow-y-auto rounded-sm border border-border-subtle divide-y divide-border-subtle";

async function load(path) {
  const response = await fetch(apiUrl(path), { cache: "no-store" });
  if (!response.ok) throw new Error("Could not read the inventory on this device.");
  return response.json();
}

/** Settings → Cloud: share every complete item with the contributor hub. */
export default function HubUpload() {
  const connected = useCloudSyncStore((s) => !!s.status?.connected);
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-fg-muted leading-snug">
        Share your fireworks and DMX lights with the Pyro Library and DMX Library, where anyone with a cloud account
        can copy them. Only complete items are uploaded, and you see the list first. Fuses are never uploaded.
      </p>
      <Button variant="outline" leading={<MdCloudUpload />} className="self-start" disabled={!connected} onClick={() => setOpen(true)}>
        Upload entire inventory
      </Button>
      {connected ? null : <p className="text-xs text-fg-muted">Connect your cloud account first.</p>}
      {open ? <UploadDialog onClose={() => setOpen(false)} /> : null}
    </div>
  );
}

function UploadDialog({ onClose }) {
  const [plan, setPlan] = useState(null);
  const [tested, setTested] = useState(() => new Set());
  const [progress, setProgress] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const stop = useRef(false);

  // Read both lists again each time, so an item fixed a moment ago counts.
  useEffect(() => {
    let active = true;
    Promise.all([load("/api/inventory"), load("/api/dmx/types")])
      .then(([inventory, lights]) => { if (active) setPlan(planHubUpload(inventory, lights)); })
      .catch((err) => { if (active) setError(err.message); });
    // Leaving the page stops the upload after the item being sent.
    return () => { active = false; stop.current = true; };
  }, []);

  const upload = async () => {
    stop.current = false;
    setProgress({ index: 0, name: plan.ready[0].name });
    try {
      setResult(await runHubUpload(plan.ready, {
        tested, stopped: () => stop.current, onProgress: (index, { name }) => setProgress({ index, name }),
      }));
    } catch (err) {
      setError(err.message);
    } finally { setProgress(null); }
  };

  const toggle = (key) => setTested((old) => {
    const next = new Set(old);
    if (!next.delete(key)) next.add(key);
    return next;
  });

  const ready = plan?.ready ?? [];
  const lights = ready.filter((entry) => entry.kind === "light");
  const busy = !!progress;

  return (
    <Modal isOpen onClose={busy ? () => {} : onClose} dismissOnBackdrop={!busy} dismissOnEscape={!busy} size="lg"
      title="Upload inventory to the contributor hub"
      footer={busy ? <Button onClick={() => { stop.current = true; }}>Stop</Button>
        : result ? <Button variant="primary" onClick={onClose}>Done</Button>
          : <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" leading={<MdCloudUpload />} disabled={!ready.length} onClick={upload}>
              {ready.length ? `Upload ${count(ready.length, "item")}` : "Nothing to upload"}
            </Button>
          </>}>
      <div className="flex flex-col gap-4 text-sm text-fg-secondary">
        {error ? <p role="alert" className="text-danger-fg">{error}</p> : null}
        {!plan && !error ? <p>Checking your inventory…</p> : null}

        {busy ? (
          <div role="status" className="flex flex-col gap-2">
            <p>Uploading {progress.index + 1} of {ready.length}: {progress.name}</p>
            <progress className="w-full" value={progress.index} max={ready.length} aria-label="Upload progress" />
          </div>
        ) : null}

        {result ? <Result result={result} /> : null}

        {plan && !busy && !result ? (
          <>
            {ready.length ? (
              <>
                <p>
                  {count(ready.length, "item is", "items are")} complete and ready. Anyone with a cloud account can copy
                  the name, manufacturer, timing, video link and 3D preview of a firework, and the channels, resting
                  values and groups of a light. Your Discord name or “Mystery user” is shown. Photos, stock and cost
                  stay on this device.
                </p>
                <p>
                  Uploaded entries cannot be edited. Items you already shared are skipped, but one you changed since
                  then is added as a new entry.
                </p>
                <details>
                  <summary className="cursor-pointer font-semibold text-fg-primary">See what will be uploaded</summary>
                  <ul className={`mt-2 ${listClass}`}>
                    {ready.map((entry) => <li key={entry.key} className="px-3 py-1.5">{entry.name}</li>)}
                  </ul>
                </details>
              </>
            ) : <p>Nothing in this inventory is complete yet.</p>}

            {lights.length ? (
              <fieldset className="flex flex-col gap-2">
                <legend className="pb-2 font-semibold text-fg-primary">Which lights did you test on real hardware?</legend>
                {lights.map((entry) => (
                  <label key={entry.key} className="flex items-center gap-2">
                    <input type="checkbox" checked={tested.has(entry.key)} onChange={() => toggle(entry.key)} />{entry.name}
                  </label>
                ))}
                <p className="text-xs text-fg-muted">The answer is shown in the DMX Library. Leave a light unchecked if you only typed it in.</p>
              </fieldset>
            ) : null}

            {plan.incomplete.length ? (
              <section>
                <h4 className="pb-2 font-semibold text-fg-primary">
                  {count(plan.incomplete.length, "incomplete item")} will not be uploaded
                </h4>
                <ul className={listClass}>
                  {plan.incomplete.map(({ key, name, gaps }) => (
                    <li key={key} className="px-3 py-1.5"><span className="text-fg-primary">{name}</span> needs {gaps.join(", ")}.</li>
                  ))}
                </ul>
              </section>
            ) : null}
          </>
        ) : null}
      </div>
    </Modal>
  );
}

function Result({ result: { added, existing, failed, left, error } }) {
  return (
    <div role="status" className="flex flex-col gap-3">
      <p>
        {count(added, "item was", "items were")} added to the hub.
        {existing ? ` ${count(existing, "item was", "items were")} already there.` : ""}
        {left ? ` ${count(left, "item was", "items were")} not uploaded.` : ""}
      </p>
      {error ? <p className="text-danger-fg">The upload stopped: {error} You can run it again safely.</p> : null}
      {failed.length ? (
        <ul className={listClass}>
          {failed.map((f) => <li key={f.key} className="px-3 py-1.5"><span className="text-fg-primary">{f.name}</span> was rejected. {f.error}</li>)}
        </ul>
      ) : null}
      {added ? <p>Other hosts will find them after they next refresh the library.</p> : null}
    </div>
  );
}
