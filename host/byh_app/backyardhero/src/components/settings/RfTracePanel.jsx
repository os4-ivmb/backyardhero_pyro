import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import { MdAdd, MdClose } from "react-icons/md";
import useStateFields from "@/store/useStateFields";
import {
  Button,
  SegmentedControl,
  Toggle,
  inputClass,
  selectClass,
  fieldHintClass,
  cn,
} from "@/design";

// RF trace viewer (os4_dongle v37 / byh_omni v47).
//
// Sources, one tab each:
//   Base      the dongle's `trace <n>` output plus the host's own `TR h`
//             contact lines. The daemon writes both to log/rf_trace.log,
//             tailed through /api/system/rf_trace.
//   Receivers omnis (or any serial device) on this host's USB, read through
//             the bridge's serial monitors (/api/system/serial_monitor).
//             `TRACE <n>` on the omni turns on its own trace.
// Every line carries the host's epoch ms, so the Stream tab merges the
// sources ticked on their tabs into one time-ordered log.

const MAX_LINES_PER_SOURCE = 10000;
const MAX_RENDERED = 3000;
const BASE = "base";
const STREAM = "__stream";
const ADD = "__add";
const LEVELS = [
  { value: 0, label: "Off" },
  { value: 1, label: "Summary" },
  { value: 2, label: "Every frame" },
];

function errText(e, fallback) {
  return e?.response?.data?.error || e?.message || fallback;
}

// Older receivers inferred "stuck" and "sent" from FIFO occupancy. A radio
// can retain a delivered reply for retries. Use the base for delivery.
function lineTone(text) {
  if (/ ok=0 | loadFail=[1-9]|TR D |TR e \S+ recovery|TR h online .*(daemon=0|ui=0)/.test(text)) return "bad";
  if (/ ok=1 .*ack=0\/|TR s .* empty=[1-9]|TR e |TR h up .*contact=0|unknown-ident/.test(text)) return "warn";
  if (/TR h online /.test(text)) return "good";
  if (text.startsWith("# ")) return "note";
  return null;
}

const TONE_CLASS = {
  bad: "text-danger",
  warn: "text-warn-fg",
  note: "text-fg-muted italic",
  good: "text-live-fg",
};

function fmtTime(t) {
  const d = new Date(t);
  return `${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, "0")}`;
}

function fmtLine(row, withSource) {
  return `${fmtTime(row.t)} ${withSource ? `[${row.src}] ` : ""}${row.text}`;
}

function capped(lines) {
  return lines.length > MAX_LINES_PER_SOURCE ? lines.slice(lines.length - MAX_LINES_PER_SOURCE) : lines;
}

function download(name, text) {
  const blob = new Blob([text], { type: "text/plain" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// The Clipboard API needs a secure context (a Pi reached over plain http on
// the AP isn't one) and can be refused by permissions, so fall back to a
// hidden textarea.
async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Refused; try the textarea route.
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand("copy");
  document.body.removeChild(ta);
  if (!ok) throw new Error("copy was refused");
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

// Scrolling log with a text filter, follow-tail, copy, download and clear.
// rows: [{ t, src, text }].
function LogView({ rows, withSource, onClear, fileStem, tall }) {
  const [filter, setFilter] = useState("");
  const [traceOnly, setTraceOnly] = useState(false);
  const [follow, setFollow] = useState(true);
  const [copyMsg, setCopyMsg] = useState(null);
  const boxRef = useRef(null);

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return rows.filter((r) => {
      if (traceOnly && !r.text.includes("TR ")) return false;
      if (!f) return true;
      return (r.text + " " + r.src).toLowerCase().includes(f);
    });
  }, [rows, filter, traceOnly]);
  const rendered = shown.length > MAX_RENDERED ? shown.slice(shown.length - MAX_RENDERED) : shown;

  useEffect(() => {
    if (follow && boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight;
  }, [rendered, follow]);

  // Copy / download take every line that passes the filter, not just the
  // rendered tail.
  const asText = () => shown.map((r) => fmtLine(r, withSource)).join("\n") + "\n";
  const copy = async () => {
    try {
      await copyText(asText());
      setCopyMsg(`Copied ${shown.length} lines`);
    } catch (e) {
      setCopyMsg(`Copy failed: ${e.message}`);
    }
    setTimeout(() => setCopyMsg(null), 2500);
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <input
          className={cn(inputClass, "w-48 h-8")}
          placeholder="Filter (e.g. RX216, TR h)"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <Toggle checked={traceOnly} onChange={setTraceOnly} label="TR lines only" />
        <Toggle checked={follow} onChange={setFollow} label="Follow" />
        <div className="ml-auto flex items-center gap-2">
          {copyMsg ? <span className="text-xs text-fg-muted">{copyMsg}</span> : null}
          <Button size="sm" variant="primary" onClick={copy} disabled={!shown.length}>
            Copy
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => download(`${fileStem}-${stamp()}.log`, asText())}
            disabled={!shown.length}
          >
            Download
          </Button>
          {onClear ? (
            <Button size="sm" variant="ghost" onClick={onClear} disabled={!rows.length}>
              Clear
            </Button>
          ) : null}
        </div>
      </div>
      <div
        ref={boxRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          if (atBottom !== follow) setFollow(atBottom);
        }}
        className={cn(
          tall ? "h-[32rem]" : "h-96",
          "overflow-auto rounded-sm bg-surface-inset border border-border p-2 font-mono text-xs leading-5 whitespace-pre"
        )}
      >
        {rendered.length === 0 ? (
          <div className="text-fg-muted">No lines yet.</div>
        ) : (
          rendered.map((r, i) => (
            <div key={i} className={TONE_CLASS[lineTone(r.text)] || "text-fg-secondary"}>
              {fmtLine(r, withSource)}
            </div>
          ))
        )}
      </div>
      <p className={fieldHintClass}>
        {shown.length} of {rows.length} lines match
        {shown.length > MAX_RENDERED ? ` (newest ${MAX_RENDERED} shown; Copy and Download take all)` : ""}.
        Red marks failed transmissions, reply queue errors, disconnects and offline receivers.
        Amber marks empty ACKs, poll backoff and updates that didn&apos;t count as contact.
      </p>
    </div>
  );
}

// ---- sources ---------------------------------------------------------------
// One state object for every source: { [key]: { key, kind, label, port,
// include, lines, open, error } }. Pollers append into it.
function useSources() {
  const [sources, setSources] = useState(() => ({
    [BASE]: { key: BASE, kind: "base", label: "Base", include: true, lines: [] },
  }));
  const append = useCallback((key, rows, patch) => {
    setSources((prev) => {
      const cur = prev[key];
      if (!cur) return prev;
      if (!rows.length && !patch) return prev;
      if (!rows.length && Object.entries(patch).every(([k, v]) => cur[k] === v)) return prev;
      const next = { ...cur, ...(patch || {}) };
      if (rows.length) {
        next.lines = capped(cur.lines.concat(rows));
        // A GETID reply names the receiver; use it as the tab label.
        if (cur.kind === "rx") {
          for (const r of rows) {
            const m = /IDENT=(\S+)/.exec(r.text);
            if (m) next.label = m[1];
          }
        }
      }
      return { ...prev, [key]: next };
    });
  }, []);
  const update = useCallback((key, patch) => {
    setSources((prev) => (prev[key] ? { ...prev, [key]: { ...prev[key], ...patch } } : prev));
  }, []);
  const addRx = useCallback((port) => {
    setSources((prev) =>
      prev[port]
        ? prev
        : {
            ...prev,
            [port]: {
              key: port,
              kind: "rx",
              port,
              label: port.replace(/^\/dev\/(cu\.|tty\.)?/, ""),
              include: true,
              lines: [],
              open: true,
              error: null,
            },
          }
    );
  }, []);
  const remove = useCallback((key) => {
    setSources((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);
  return { sources, append, update, addRx, remove };
}

// Tails rf_trace.log into the Base source. Lines are `<epoch ms> <text>`;
// older daemons wrote a clock time instead, which gets the arrival time.
function useBasePoller(append) {
  const offsetRef = useRef(undefined);
  useEffect(() => {
    let stop = false;
    let timer;
    const poll = async () => {
      try {
        const params = offsetRef.current === undefined ? {} : { offset: offsetRef.current };
        const { data } = await axios.get("/api/system/rf_trace", { params });
        if (stop) return;
        offsetRef.current = data.offset;
        const now = Date.now();
        const rows = (data.text || "")
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const m = /^(\d{12,14}) (.*)$/.exec(line);
            return m
              ? { t: Number(m[1]), src: "Base", text: m[2] }
              : { t: now, src: "Base", text: line.replace(/^\d\d:\d\d:\d\d\.\d{3} /, "") };
          });
        if (data.reset) rows.unshift({ t: now, src: "Base", text: "# log rotated or cleared" });
        append(BASE, rows);
      } catch {
        // The daemon or the API being away just means no new lines.
      }
      if (!stop) timer = setTimeout(poll, 700);
    };
    poll();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [append]);
  return offsetRef;
}

// Tails every receiver source's bridge monitor.
function useReceiverPoller(sources, append) {
  const sinceRef = useRef({});
  const portsRef = useRef([]);
  portsRef.current = Object.values(sources)
    .filter((s) => s.kind === "rx")
    .map((s) => ({ port: s.port, label: s.label }));

  useEffect(() => {
    let stop = false;
    let timer;
    const poll = async () => {
      for (const { port, label } of portsRef.current) {
        try {
          const since = sinceRef.current[port] || 0;
          const { data } = await axios.get("/api/system/serial_monitor", {
            params: { op: "tail", port, since },
          });
          if (stop) return;
          sinceRef.current[port] = data.next < since ? 0 : data.next;
          const rows = (data.lines || []).map(([, t, text]) => ({ t, src: label, text }));
          if (data.dropped) {
            rows.unshift({ t: Date.now(), src: label, text: `# ${data.dropped} lines dropped (polling fell behind)` });
          }
          append(port, rows, { open: !!data.open, error: data.error || null });
        } catch (e) {
          if (!stop) append(port, [], { error: errText(e, "Bridge unreachable") });
        }
      }
      if (!stop) timer = setTimeout(poll, 500);
    };
    poll();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [append]);
  return sinceRef;
}

// ---- tab bodies ------------------------------------------------------------
function BaseTab({ source, onClear }) {
  const stateData = useStateFields(["fw_state.settings"]);
  const reported = stateData?.fw_state?.settings?.rf?.trace_level;
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);

  const setLevel = async (level) => {
    setBusy(true);
    setMsg(null);
    try {
      await axios.post("/api/system/cmd_daemon", { type: "set_rf_trace", level });
    } catch (e) {
      setMsg(errText(e, "Couldn't send the trace command."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <SegmentedControl
          className="self-start"
          label="Base trace level"
          value={reported ?? -1}
          options={LEVELS}
          onChange={setLevel}
          disabled={busy}
        />
        <span className="text-xs text-fg-muted">
          {reported == null
            ? "The base hasn't reported a trace level (needs os4_dongle v37 or byh_omni v47)."
            : `Base reports level ${reported}.`}
        </span>
      </div>
      <p className={fieldHintClass}>
        Summary: one line a second per receiver (frames sent, delivered, empty ACKs, status replies, ms
        since its last status). Every frame adds a line per radio exchange; leave it on only while
        diagnosing. Tracing turns off when the base reboots. While tracing, the host adds its own{" "}
        <code>TR h</code> lines: whether each report counted as contact, and every time a receiver goes
        online or offline (daemon = allowed to load and fire, ui = shown online).
      </p>
      {msg ? <p className="text-xs text-danger-fg">{msg}</p> : null}
      <LogView rows={source.lines} onClear={onClear} fileStem="base-rf-trace" />
    </div>
  );
}

function ReceiverTab({ source, onRemove, onClear }) {
  const [cmd, setCmd] = useState("");
  const [msg, setMsg] = useState(null);

  const post = async (body) => {
    setMsg(null);
    try {
      await axios.post("/api/system/serial_monitor", { port: source.port, ...body });
    } catch (e) {
      setMsg(errText(e, `Couldn't ${body.op}.`));
    }
  };
  const send = (line) => post({ op: "send", line });

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-fg-muted">
          {source.open ? `Open: ${source.port} @ 115200` : `Closed: ${source.port}`}
        </span>
        {source.open ? null : (
          <Button size="sm" variant="outline" onClick={() => post({ op: "start", baud: 115200 })}>
            Reconnect
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onRemove}>
          Disconnect and remove
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {[0, 1, 2].map((n) => (
          <Button key={n} size="sm" variant="subtle" disabled={!source.open} onClick={() => send(`TRACE ${n}`)}>
            TRACE {n}
          </Button>
        ))}
        <Button size="sm" variant="subtle" disabled={!source.open} onClick={() => send("GETID")}>
          GETID
        </Button>
        <Button size="sm" variant="subtle" disabled={!source.open} onClick={() => send("GETRF")}>
          GETRF
        </Button>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!cmd.trim()) return;
            send(cmd.trim());
            setCmd("");
          }}
        >
          <input
            className={cn(inputClass, "w-56 h-8 font-mono")}
            placeholder="Send a line…"
            value={cmd}
            disabled={!source.open}
            onChange={(e) => setCmd(e.target.value)}
          />
          <Button size="sm" variant="outline" type="submit" disabled={!source.open || !cmd.trim()}>
            Send
          </Button>
        </form>
      </div>
      <p className={fieldHintClass}>
        TRACE 1 summarizes received frames and reply writes each second. TRACE 2 adds each frame.
        On Omni v51+, <code>loadFail</code> counts rejected writes. Older <code>stuck</code> and{" "}
        <code>sent</code> labels only describe the local queue. Check the base&apos;s <code>TR x</code>{" "}
        lines for delivery. <code>ack=1/10/32</code> is a status reply and <code>ack=0/0/0</code>{" "}
        means no payload arrived. Tracing turns off on reboot. GETID names the tab.
      </p>
      {msg || source.error ? <p className="text-xs text-danger-fg">{msg || source.error}</p> : null}
      <LogView rows={source.lines} onClear={onClear} fileStem={`receiver-${source.label}`} />
    </div>
  );
}

function AddReceiverTab({ taken, onAdded }) {
  const [ports, setPorts] = useState([]);
  const [donglePort, setDonglePort] = useState("");
  const [port, setPort] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const takenKey = taken.join("\n");

  const loadPorts = useCallback(async () => {
    setMsg(null);
    try {
      const { data } = await axios.get("/api/system/serial_monitor", { params: { op: "ports" } });
      const open = takenKey ? takenKey.split("\n") : [];
      // USB devices first; the base's own port and ports already open are left out.
      const list = (data.ports || [])
        .filter((p) => p.device !== data.dongle_port && !open.includes(p.device))
        .sort((a, b) => (b.vid != null) - (a.vid != null));
      setPorts(list);
      setDonglePort(data.dongle_port || "");
      setPort((cur) => (list.some((p) => p.device === cur) ? cur : list[0]?.device || ""));
    } catch (e) {
      setMsg(errText(e, "Couldn't list serial ports."));
    }
  }, [takenKey]);

  useEffect(() => {
    loadPorts();
  }, [loadPorts]);

  const connect = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await axios.post("/api/system/serial_monitor", { op: "start", port, baud: 115200 });
      onAdded(port);
      // Ask the receiver who it is so the tab gets its name.
      axios.post("/api/system/serial_monitor", { op: "send", port, line: "GETID" }).catch(() => {});
    } catch (e) {
      setMsg(errText(e, "Couldn't open the port."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <select className={cn(selectClass, "w-72 h-8")} value={port} onChange={(e) => setPort(e.target.value)}>
          {ports.length === 0 && <option value="">No free serial ports</option>}
          {ports.map((p) => (
            <option key={p.device} value={p.device}>
              {p.device}
              {p.desc ? ` — ${p.desc}` : ""}
            </option>
          ))}
        </select>
        <Button size="sm" variant="ghost" onClick={loadPorts}>
          Refresh
        </Button>
        <Button size="sm" variant="primary" disabled={!port || busy} onClick={connect}>
          Connect
        </Button>
      </div>
      <p className={fieldHintClass}>
        Plug the receiver into this host&apos;s USB and pick its port. Each receiver gets its own tab
        (115200 baud).{donglePort ? ` The base on ${donglePort} isn't listed.` : ""}
      </p>
      {msg ? <p className="text-xs text-danger-fg">{msg}</p> : null}
    </div>
  );
}

// ---- panel -----------------------------------------------------------------
export default function RfTracePanel() {
  const { sources, append, update, addRx, remove } = useSources();
  const [tab, setTab] = useState(STREAM);
  const baseOffsetRef = useBasePoller(append);
  const rxSinceRef = useReceiverPoller(sources, append);

  // Pick up monitors left open in the bridge (an earlier visit, another
  // browser).
  useEffect(() => {
    axios
      .get("/api/system/serial_monitor", { params: { op: "list" } })
      .then(({ data }) => (data.monitors || []).forEach((m) => addRx(m.port)))
      .catch(() => {});
  }, [addRx]);

  const list = Object.values(sources);
  const rxPorts = list.filter((s) => s.kind === "rx").map((s) => s.port);
  const included = list.filter((s) => s.include);
  const stream = useMemo(() => {
    const rows = [];
    for (const s of Object.values(sources)) {
      if (!s.include) continue;
      for (const r of s.lines) rows.push({ ...r, src: s.label });
    }
    // Stable sort keeps each source's own order for equal stamps.
    return rows.sort((a, b) => a.t - b.t);
  }, [sources]);

  const clearSource = (key) => update(key, { lines: [] });
  const clearBase = async () => {
    clearSource(BASE);
    try {
      await axios.delete("/api/system/rf_trace");
      baseOffsetRef.current = 0;
    } catch {
      // Cleared on screen; the file keeps its lines.
    }
  };
  const removeRx = async (port) => {
    try {
      await axios.post("/api/system/serial_monitor", { op: "stop", port });
    } catch {
      // Gone already, or the bridge is away: drop the tab regardless.
    }
    delete rxSinceRef.current[port];
    remove(port);
    setTab(STREAM);
  };

  const tabClass = (active) =>
    cn(
      "px-3 h-10 -mb-px border-b-2 inline-flex items-center gap-2 text-sm transition-colors whitespace-nowrap",
      active ? "text-fg-primary border-accent font-semibold" : "text-fg-muted border-transparent hover:text-fg-secondary"
    );

  const active = sources[tab];

  return (
    <div className="flex flex-col gap-4">
      <div
        role="tablist"
        aria-label="Trace sources"
        className="flex items-stretch gap-1 border-b border-border-subtle overflow-x-auto overflow-y-hidden"
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === STREAM}
          className={tabClass(tab === STREAM)}
          onClick={() => setTab(STREAM)}
        >
          Stream
          <span className="text-2xs text-fg-muted font-normal">{included.length} on</span>
        </button>
        {list.map((s) => (
          <div key={s.key} role="tab" aria-selected={tab === s.key} className={tabClass(tab === s.key)}>
            <input
              type="checkbox"
              className="cursor-pointer accent-[rgb(var(--accent))]"
              checked={s.include}
              title="Include in the stream"
              aria-label={`Include ${s.label} in the stream`}
              onChange={(e) => update(s.key, { include: e.target.checked })}
            />
            <button type="button" onClick={() => setTab(s.key)} className="inline-flex items-center gap-1.5">
              {s.kind === "rx" ? (
                <span
                  className={cn("w-1.5 h-1.5 rounded-full", s.open ? "bg-live" : "bg-fg-muted")}
                  title={s.open ? "Port open" : "Port closed"}
                />
              ) : null}
              {s.label}
            </button>
            {s.kind === "rx" ? (
              <button
                type="button"
                className="text-fg-muted hover:text-fg-primary"
                title="Disconnect and remove"
                aria-label={`Remove ${s.label}`}
                onClick={() => removeRx(s.port)}
              >
                <MdClose />
              </button>
            ) : null}
          </div>
        ))}
        <button
          type="button"
          role="tab"
          aria-selected={tab === ADD}
          className={tabClass(tab === ADD)}
          onClick={() => setTab(ADD)}
        >
          <MdAdd /> Receiver
        </button>
      </div>

      {tab === STREAM ? (
        <div className="flex flex-col gap-2">
          <p className={fieldHintClass}>
            Every source ticked on its tab, merged by the time this host received each line.
            {included.length === 0 ? " Nothing is ticked." : ` Including: ${included.map((s) => s.label).join(", ")}.`}
          </p>
          <LogView rows={stream} withSource tall fileStem="rf-trace-stream" />
        </div>
      ) : null}
      {tab === BASE && active ? <BaseTab source={active} onClear={clearBase} /> : null}
      {active?.kind === "rx" ? (
        <ReceiverTab
          key={active.key}
          source={active}
          onRemove={() => removeRx(active.port)}
          onClear={() => clearSource(active.key)}
        />
      ) : null}
      {tab === ADD ? (
        <AddReceiverTab
          taken={rxPorts}
          onAdded={(port) => {
            addRx(port);
            setTab(port);
          }}
        />
      ) : null}
    </div>
  );
}
