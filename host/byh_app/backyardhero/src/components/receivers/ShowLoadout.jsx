import { useEffect, useMemo, useState } from "react";
import axios from "axios";
import { MdArrowBack, MdDownload, MdLabel, MdPrint } from "react-icons/md";
import useAppStore from "@/store/useAppStore";
import useStateFields from "@/store/useStateFields";
import { Button, cn } from "@/design";
import { asyncAlert } from "@/components/common/AsyncPrompt";
import { buildLoadout } from "@/util/loadout";
import { parseMetadata, toInventoryById } from "@/util/segments";
import { buildShowReceiverCueMap } from "@/util/showReceivers";
import { buildWireLabelsHtml, describeCueItem } from "@/util/wireLabels";
import { audioFieldFromShow } from "@/utils/audioTracks";
import { HARDWARE } from "@/util/clientEnv";
import { showConfigOf } from "@/util/showConfig";
import LoadoutChecklist from "../loadout/LoadoutChecklist";
import dynamic from "next/dynamic";

const SpatialLayoutMap = dynamic(() => import("../builder/SpatialLayoutMap"), { ssr: false });

function SpatialLayout({ stagedShow, receivers }) {
  const [open, setOpen] = useState(false);
  const updateShow = useAppStore(s => s.updateShow);
  const [receiverLocations, setReceiverLocations] = useState(() => parseMetadata(stagedShow.receiver_locations));
  // Save receiver locations to show data. The DB column is a TEXT
  // (JSON-encoded), so we stringify before patching -- keeping the
  // stagedShow.receiver_locations field in the same shape downstream
  // consumers (the builder, ShowControl) already expect.
  const saveReceiverLocations = async () => {
    if (!stagedShow.id) {
      await asyncAlert("Please save the show first before saving receiver locations.");
      return;
    }

    try {
      // Rebuild the full audio blob from the staged tracks so this partial
      // save doesn't clobber a multi-track show down to its first track --
      // the API persists whatever `audioFile` we send as the show's entire
      // `audio_file` column.
      const audioBlob = Array.isArray(stagedShow.audioTracks) && stagedShow.audioTracks.length
        ? audioFieldFromShow({
            tracks: stagedShow.audioTracks,
            audioOffsetMs: stagedShow.audioOffsetMs,
          })
        : (stagedShow.audioFile || null);
      const updatedShowData = {
        ...stagedShow,
        audioFile: audioBlob,
        receiver_locations:
          receiverLocations && Object.keys(receiverLocations).length > 0
            ? JSON.stringify(receiverLocations)
            : null,
      };

      const result = await updateShow(stagedShow.id, updatedShowData);
      if (!result?.ok) throw new Error(result?.error || 'Location save failed');
      await asyncAlert("Receiver locations saved successfully!");
    } catch (error) {
      console.error('Failed to save receiver locations:', error);
      await asyncAlert("Failed to save receiver locations. Please try again.");
    }
  };


  return <details onToggle={e => setOpen(e.currentTarget.open)} className="mt-6 border-t border-border-subtle pt-4">
    <summary className="font-semibold cursor-pointer mb-3">Spatial layout</summary>
    {open && <SpatialLayoutMap receivers={receivers} items={stagedShow.items || []}
      receiverLocations={receiverLocations} setReceiverLocations={setReceiverLocations}
      onSaveLocations={saveReceiverLocations} showSaveButton
      audienceYaw={showConfigOf(stagedShow).audienceAngle?.yaw} />}
  </details>;
}

function OutputActions({ stagedShow, plan, mobile }) {
  const [format, setFormat] = useState("letter");
  const [busy, setBusy] = useState(false);

  async function output(print) {
    setBusy(true);
    try {
      const { loadoutPdf } = await import("@/util/loadoutPdf");
      const name = stagedShow.name || "Show";
      const doc = loadoutPdf(name, plan, format);
      if (!print) {
        doc.save(name.replace(/[^a-z0-9]/gi, "_").toLowerCase() + "_loadout.pdf");
        return;
      }
      // Print the identical paginated document, regardless of the active tab.
      const url = URL.createObjectURL(doc.output("blob"));
      const frame = document.createElement("iframe");
      frame.setAttribute("aria-hidden", "true");
      Object.assign(frame.style, { position: "fixed", left: "-10000px", width: "8.5in", height: "11in" });
      frame.onload = () => {
        try {
          frame.contentWindow.print();
        } catch {
          doc.save("loadout.pdf");
        }
      };
      frame.src = url;
      document.body.appendChild(frame);
      setTimeout(() => { frame.remove(); URL.revokeObjectURL(url); }, 120000);
    } catch (error) {
      console.error(error);
      await asyncAlert("Could not create the loadout PDF. Check the show data and try again.");
    } finally {
      setBusy(false);
    }
  }

  const printWireLabels = async () => {
    const labels = plan.receivers.flatMap(receiver => receiver.cues.map(cue => ({
      rx: receiver.id, cue: cue.target, rxLabel: receiver.label,
      desc: cue.items.map(item => describeCueItem({ name: item.name, multiple: item.qty }, item.segment)).join(" + "),
    })));
    if (labels.length === 0) {
      await asyncAlert("No cues have items assigned, so there are no wire labels to print.");
      return;
    }

    // Print from an offscreen iframe rather than window.open: the macOS
    // (Electron) build denies about:blank pop-ups, and browsers may block them.
    // The sheet's own script calls print() on load, printing only the iframe.
    document.getElementById('wire-labels-print-frame')?.remove();
    const frame = document.createElement('iframe');
    frame.id = 'wire-labels-print-frame';
    frame.setAttribute('aria-hidden', 'true');
    // Real page-sized box (offscreen, not display:none) so the fit-to-width
    // script can measure text before printing.
    Object.assign(frame.style, {
      position: 'fixed', left: '-10000px', top: '0', width: '8.5in', height: '11in', border: '0',
    });
    frame.srcdoc = buildWireLabelsHtml(labels, `${stagedShow?.name || 'Show'} - Wire Labels`);
    frame.addEventListener('load', () => {
      frame.contentWindow?.addEventListener('afterprint', () => setTimeout(() => frame.remove(), 0));
    });
    document.body.appendChild(frame);
  };


  return <div className="flex gap-2 flex-wrap items-center">
    {!mobile && <Button leading={<MdLabel />} onClick={printWireLabels}>Wire Labels</Button>}
    <select aria-label="Paper size" value={format} onChange={e => setFormat(e.target.value)}
      className="rounded border border-border bg-surface-1 h-9 px-2">
      <option value="letter">Letter</option><option value="a4">A4</option>
    </select>
    {!mobile && <Button leading={<MdPrint />} disabled={busy} onClick={() => output(true)}>Print</Button>}
    <Button variant="primary" leading={<MdDownload />} loading={busy} onClick={() => output(false)}>Export PDF</Button>
  </div>;
}

export default function ShowLoadout({ setCurrentTab, mobile = false }) {
  const stagedShow = useAppStore(s => s.stagedShow);
  const inventory = useAppStore(s => s.inventory);
  const configured = useAppStore(s => s.systemConfig?.receivers);
  const live = useStateFields(["fw_state.receivers"]);
  const hardware = stagedShow?.showReceivers?.length ? configured : live.fw_state?.receivers || configured;
  const [data, setData] = useState(null);
  const [retry, setRetry] = useState(0);
  const id = stagedShow?.id;

  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    axios.get("/api/racks", { params: { show_id: id }, signal: controller.signal })
      .then(({ data: racks }) => {
        if (!controller.signal.aborted) setData({ id, racks });
      })
      .catch(() => { if (!controller.signal.aborted) setData({ id, error: true }); });
    return () => controller.abort();
  }, [id, retry]);

  const plan = useMemo(() => data?.id === id && data?.racks
    ? buildLoadout(stagedShow, data.racks, inventory, hardware) : null, [stagedShow, id, data, inventory, hardware]);
  const revision = useMemo(() => JSON.stringify(plan), [plan]);
  const inventoryMap = useMemo(() => toInventoryById(inventory), [inventory]);
  const receivers = useMemo(() => {
    const map = buildShowReceiverCueMap(hardware, stagedShow?.showReceivers);
    return Object.fromEntries((plan?.receivers || []).filter(r => map[r.id]).map(r => [r.id, map[r.id]]));
  }, [plan, hardware, stagedShow?.showReceivers]);

  if (!id) return <p className="p-6">Stage a show to view its loadout.</p>;
  if (data?.id === id && data.error) return <div className="p-6 space-y-3">
    <p role="alert">Could not load the rack plan for this show.</p>
    <Button onClick={() => { setData(null); setRetry(n => n + 1); }}>Retry</Button>
  </div>;
  if (!plan) return <p role="status" className="p-6">Loading show loadout…</p>;

  const actions = <OutputActions stagedShow={stagedShow} plan={plan} mobile={mobile} />;
  return <div className={cn("w-full max-w-5xl mx-auto text-sm [overflow-wrap:anywhere]", mobile ? "p-3 pb-8" : "px-6 py-5")}>
    <header className="flex flex-wrap justify-between items-center gap-3 pb-3">
      <div>
        {setCurrentTab && HARDWARE && <button type="button" onClick={() => setCurrentTab(mobile ? "main" : "receivers")}
          className="inline-flex gap-1 items-center text-fg-secondary hover:text-fg-primary pb-1">
          <MdArrowBack />{mobile ? "Console" : "Receivers"}
        </button>}
        <h1 className="text-xl sm:text-2xl font-semibold tracking-tight">Show loadout</h1>
        <p className="text-fg-secondary mt-1">{stagedShow.name}</p>
      </div>
      {!mobile && actions}
    </header>
    <LoadoutChecklist key={id + "/" + revision} revision={revision} showId={id} name={stagedShow.name || "Show"} plan={plan} inventory={inventoryMap} />
    {mobile && <div className="mt-5">{actions}</div>}
    {!mobile && Object.keys(receivers).length > 0 && <SpatialLayout key={id} stagedShow={stagedShow} receivers={receivers} />}
  </div>;
}
