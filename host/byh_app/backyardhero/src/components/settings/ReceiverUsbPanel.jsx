import { useCallback, useEffect, useState } from "react";
import axios from "axios";
import { MdRefresh, MdUsb } from "react-icons/md";
import { Badge, Button, Field, Modal, SegmentedControl, inputClass } from "@/design";
import useAppStore from "@/store/useAppStore";
import useStateFields from "@/store/useStateFields";
import { flashActive, PRODUCT_BIN_PREFIX, receiverUsbFiles } from "@/util/firmwareVersion";

const API = "/api/system/receiver_usb_flash";
const PRODUCTS = { omni: "Omni", receiver: "Dedicated receiver" };
const PHASES = {
  preparing: "Preparing", connecting: "Connecting", writing: "Writing",
  verifying: "Verifying", rebooting: "Waiting for reboot", provisioning: "Setting identity",
  done: "Verified", aborted: "Aborted", error: "Failed",
};

function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(",")[1]);
    reader.onerror = () => reject(new Error("Could not read " + file.name));
    reader.readAsDataURL(file);
  });
}

function UsbStatus({ job, abort }) {
  const active = flashActive(job);
  const done = job.phase === "done" && job.verified;
  const { product, version, port } = job.expected || {};
  return (
    <div className="rounded border border-border bg-surface-inset p-3 space-y-2 text-sm">
      <div className="flex flex-wrap gap-2 items-center" role="status">
        <Badge tone={active ? "live" : done ? "ok" : "danger"}>{PHASES[job.phase]}</Badge>
        <span>{PRODUCTS[product]} v{version} · {job.port || port}</span>
        {done && job.identity && <span>· {job.identity.ident} · Node {job.identity.node} · Board v{job.identity.board}</span>}
        {active && <Button className="ml-auto" size="sm" variant="danger" onClick={abort}>Abort flash</Button>}
      </div>
      {active && (
        <div className="flex items-center gap-2">
          <progress className="flex-1 h-2 accent-accent" value={job.overall_pct || 0} max={100} />
          <span className="tabular-nums">{job.overall_pct || 0}%</span>
        </div>
      )}
      {(job.error || job.driver_error) && <p className="text-danger-fg">{job.error || job.driver_error}</p>}
      {!!job.log_tail?.length && (
        <details>
          <summary className="text-xs cursor-pointer text-fg-muted">Flash log</summary>
          <pre className="max-h-44 overflow-auto text-xs mt-2 whitespace-pre-wrap break-all">{job.log_tail.join("\n")}</pre>
        </details>
      )}
    </div>
  );
}

export default function ReceiverUsbPanel() {
  const { fw_state: fw } = useStateFields([
    "fw_state.receiver_usb", "fw_state.firmware_requests", "fw_state.ota", "fw_state.dongle_ota", "fw_state.daemon_active",
    "fw_state.device_is_armed", "fw_state.show_loaded",
  ]);
  const { latestFirmware, fetchLatestFirmware, latestFirmwareLoading } = useAppStore();
  const [ports, setPorts] = useState([]);
  const [scanning, setScanning] = useState(false);
  const [portError, setPortError] = useState("");
  const [token, setToken] = useState("");
  const [product, setProduct] = useState("");
  const [mode, setMode] = useState("app");
  const [node, setNode] = useState("");
  const [ident, setIdent] = useState("");
  const [board, setBoard] = useState("");
  const [files, setFiles] = useState(null);
  const [error, setError] = useState("");
  const [review, setReview] = useState(null);
  const [sending, setSending] = useState(false);
  const [pending, setPending] = useState(null);

  const job = fw.receiver_usb;
  const active = flashActive(job);
  const request = fw.firmware_requests?.receiver_usb;
  const queued = request?.phase === "queued";
  const busy = active || sending || !!pending || queued;
  const selected = ports.find((p) => p.token === token);
  const full = mode === "full";
  const identity = full ? { node: Number(node), board: Number(board), ident: ident || `RX${Number(node)}` } : undefined;
  const validIdentity = !full || (Number.isInteger(identity.node) && identity.node >= 1 && identity.node <= 65535 &&
    Number.isInteger(identity.board) && identity.board >= 1 && identity.board <= 255 && /^[!-~]{1,8}$/.test(identity.ident));
  const latest = latestFirmware?.[product];
  const available = latest?.available && !latest.stale && !latest.legacy && (!full || latest.full);
  const blocked = !fw.daemon_active ? "Waiting for the host daemon."
    : fw.device_is_armed || fw.show_loaded ? "Disarm and unload the show before flashing."
    : flashActive(fw.ota) || flashActive(fw.dongle_ota) ? "Another firmware update is in progress." : "";
  const ready = !busy && !blocked && !scanning && selected && product && validIdentity;

  const refresh = useCallback(async () => {
    setScanning(true);
    setPortError("");
    try {
      const { data } = await axios.get(API);
      setPorts(data.ports);
      setToken((prev) => data.ports.some((p) => p.token === prev && !p.monitored && !p.base) ? prev : "");
    } catch (err) {
      setPorts([]);
      setToken("");
      setPortError(err.response?.data?.error || err.message);
    } finally {
      setScanning(false);
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    if (!pending) return;
    if (request?.job_id === pending || job?.expected?.job_id === pending) {
      setPending(null);
      setToken("");
      return;
    }
    const timer = setTimeout(() => {
      setPending(null);
      setError("The host has not acknowledged this job. Check the daemon and flash status before retrying.");
    }, 12000);
    return () => clearTimeout(timer);
  }, [pending, request?.job_id, job?.expected?.job_id]);

  function chooseFiles(event) {
    setError("");
    setFiles(null);
    try {
      setFiles(receiverUsbFiles([...event.target.files], mode));
    } catch (err) {
      event.target.value = "";
      setError(err.message);
    }
  }

  async function start() {
    if (!ready || !review) return;
    setSending(true);
    setError("");
    setReview(null);
    try {
      const images = {};
      if (review.source === "upload") {
        for (const [kind, file] of Object.entries(files)) images[kind] = await readFile(file);
      }
      const { data } = await axios.post(API, {
        ...review, mode, product, images, identity, port: selected.device, token, releaseBase: selected.base,
      });
      setPending(data.job_id);
    } catch (err) {
      setError(err.response?.data?.error || err.message);
    } finally {
      setSending(false);
    }
  }

  async function abort() {
    try {
      await axios.delete(API, { data: { job_id: job.expected.job_id } });
    } catch (err) {
      setError(err.response?.data?.error || err.message);
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-fg-secondary">Connect the board to the host running Backyard Hero. It doesn’t need to be in your receiver list.</p>
      <fieldset disabled={busy} className="space-y-4 min-w-0">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Host USB port" htmlFor="rx-usb-port">
            <div className="flex items-center gap-2">
              <select id="rx-usb-port" className={inputClass + " min-w-0 cursor-pointer"} value={token} onChange={(e) => setToken(e.target.value)}>
                <option value="">{scanning ? "Scanning…" : ports.length ? "Select a port" : "No boards detected"}</option>
                {ports.map((p) => (
                  <option key={p.token} value={p.token} disabled={p.monitored || (p.base && !p.bootloader)}>
                    {p.device} · {p.monitored ? "Monitor open" : p.bootloader ? "Bootloader" : p.base ? "Base" : p.desc}
                  </option>
                ))}
              </select>
              <Button variant="outline" leading={<MdRefresh />} disabled={scanning} onClick={refresh}>Refresh</Button>
            </div>
          </Field>
          <Field label="Hardware" htmlFor="rx-usb-product">
            <select id="rx-usb-product" className={inputClass + " min-w-0 cursor-pointer"} value={product} onChange={(e) => {
              setProduct(e.target.value); setFiles(null); setError("");
            }}>
              <option value="">Choose board type</option>
              {Object.entries(PRODUCTS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </Field>
        </div>
        {portError ? <p role="alert" className="text-danger-fg text-xs">{portError}</p> :
          <p className="text-xs text-fg-muted">Missing or reserved port? Close its serial monitor. On the receiver, hold BOOT, tap RESET, release BOOT, then refresh.</p>}
        <div className="flex flex-wrap gap-3 items-center">
          <SegmentedControl label="Flash mode" value={mode} onChange={(value) => {
            if (mode !== value) { setMode(value); setFiles(null); setError(""); }
          }} options={[{ label: "Update", value: "app" }, { label: "Full install", value: "full" }]} />
          <p className="text-xs text-fg-secondary flex-1 min-w-52">
            {full ? "For a bare board or recovery. Writes the bootloader, partitions, boot selector and app, then sets the identity."
              : "Updates the app and resets the boot slot. Keeps the existing identity and settings."}
          </p>
        </div>
        {full && (
          <div className="grid sm:grid-cols-3 gap-3">
            <Field label="Node number" htmlFor="rx-usb-node" hint="1–65535, unique in your fleet">
              <input id="rx-usb-node" className={inputClass} type="number" min={1} max={65535} value={node} onChange={(e) => setNode(e.target.value)} />
            </Field>
            <Field label="Ident" htmlFor="rx-usb-ident" hint="Up to 8 ASCII characters, no spaces">
              <input id="rx-usb-ident" className={inputClass} maxLength={8} placeholder={node ? `RX${Number(node)}` : "RX…"} value={ident} onChange={(e) => setIdent(e.target.value)} />
            </Field>
            <Field label="Board revision" htmlFor="rx-usb-board" hint="1–255, printed on the PCB">
              <input id="rx-usb-board" className={inputClass} type="number" min={1} max={255} value={board} onChange={(e) => setBoard(e.target.value)} />
            </Field>
          </div>
        )}
        <div className="border-t border-border-subtle pt-3 flex flex-wrap gap-3 items-end">
          <Field className="flex-1 min-w-52" htmlFor="rx-usb-file" label={full ? "Four .bin files from one build" : "Application .bin"}
            hint={full ? "Select the app, .bootloader.bin, .partitions.bin and .boot_app0.bin together." :
              product ? `Choose ${PRODUCT_BIN_PREFIX[product]}_v<N>.bin.` : "Choose the app built for your board."}>
            <input key={mode + product} id="rx-usb-file" type="file" accept=".bin" multiple={full}
              className="text-sm text-fg-secondary w-full file:mr-3 file:bg-surface-3 file:text-fg-primary file:px-3 file:py-2 file:rounded file:border-0"
              onChange={chooseFiles} />
          </Field>
          <Button className="sm:mb-6" variant="primary" leading={<MdUsb />} disabled={!ready || !files}
            onClick={() => setReview({ source: "upload" })}>Flash {full ? "files" : "file"}</Button>
        </div>
        <div className="flex flex-wrap gap-2 items-center text-xs text-fg-muted">
          <Button size="sm" variant="ghost" leading={<MdRefresh />} onClick={() => fetchLatestFirmware(true)} loading={latestFirmwareLoading}>
            Check for updates
          </Button>
          {available ? (
            <Button size="sm" disabled={!ready} onClick={() => setReview({ source: "latest", version: latest.version, sha256: latest.sha256 })}>
              Flash latest (v{latest.version})
            </Button>
          ) : product && latest && <span>No compatible signed {full ? "full build" : "update"} available. Use local files.</span>}
        </div>
      </fieldset>
      {blocked && <p className="text-sm text-warn-fg">{blocked}</p>}
      {error && <p role="alert" className="text-sm text-danger-fg">{error}</p>}
      {sending || pending || queued ? <p role="status" className="text-sm text-fg-secondary">{sending ? "Preparing firmware…" : "Waiting for the host…"}</p> :
        request?.phase === "rejected" && !active ? <p role="alert" className="text-sm text-danger-fg">{request.error}</p> :
        job?.phase && job.phase !== "idle" && <UsbStatus job={job} abort={abort} />}
      <Modal isOpen={!!review} onClose={() => setReview(null)} title={full ? "Confirm full install" : "Confirm USB update"}
        footer={<><Button onClick={() => setReview(null)}>Cancel</Button>
          <Button variant={full ? "warn" : "primary"} disabled={!ready} onClick={start}>{full ? "Install and set identity" : "Update firmware"}</Button></>}>
        <div className="text-sm space-y-3">
          <p>Flash <strong>{review?.source === "latest" ? `v${review.version}` : files?.app?.name}</strong> to the {PRODUCTS[product]} on <strong>{selected?.device}</strong>?</p>
          {selected?.base && <p className="text-warn-fg">The host assigned this bootloader port to the base. Continue only if this is the receiver you connected.</p>}
          {full && <p className="text-warn-fg">This will replace the bootloader, partition table and any existing identity. Set node {node}, ident {identity.ident}, board v{board}.</p>}
          <p>Keep the board connected until the host verifies the installation.</p>
          {blocked && <p className="text-warn-fg">{blocked}</p>}
        </div>
      </Modal>
    </div>
  );
}
