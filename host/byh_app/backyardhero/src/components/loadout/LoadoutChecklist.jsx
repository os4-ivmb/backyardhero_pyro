import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { MdCheck, MdCheckCircle, MdExpandMore, MdRestartAlt } from "react-icons/md";
import { age } from "@/util/loadoutSession/client";
import HelperSession from "./HelperSession";
import { Button, Modal, cn } from "@/design";
import { asyncConfirm } from "@/components/common/AsyncPrompt";
import { address, checklist, connectionLabel, position, rowConnections, shellLabel, totalUnits } from "@/util/loadout";

const panel = "rounded-md border border-border-subtle bg-surface-1 divide-y divide-border-subtle";
const columns = "grid md:grid-cols-2 bg-surface-1 [&>*]:border-border-subtle [&>*:not(:first-child)]:border-t md:[&>*:nth-child(2)]:border-t-0 md:[&>*:nth-child(even)]:border-l";
const hint = "text-sm text-fg-secondary";
const secondary = "text-xs leading-relaxed text-fg-secondary";
const title = "font-semibold text-base text-fg-primary";

const Attribution = createContext(null);

// Only attribution labels need to update every second. Keep the rack
// grid, receiver search and inventory outside the clock's render loop.
function LiveLabels({ checks, clockOffset, children }) {
  const [now, setNow] = useState(Date.now);
  const active = !!checks;
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return <Attribution.Provider value={checks && { checks, now: now + clockOffset }}>{children}</Attribution.Provider>;
}

function CheckedBy({ task }) {
  const live = useContext(Attribution);
  const check = live?.checks[task];
  return check && <span className="block text-xs text-ok-fg [overflow-wrap:anywhere]">
    {check.name} · {age(live.now - check.at)}
  </span>;
}

function Mark({ done }) {
  return <span aria-hidden className={cn("shrink-0 grid place-items-center w-5 h-5 rounded border",
    done ? "bg-ok border-ok text-surface-base" : "border-border-strong bg-surface-inset")}>
    {done && <MdCheck className="text-lg" />}
  </span>;
}

function Count({ keys, checks }) {
  const done = keys.filter(k => checks.has(k)).length;
  return <span className={cn("inline-flex items-center gap-1 text-xs font-mono shrink-0",
    keys.length && done === keys.length ? "text-ok-fg" : "text-fg-secondary")}>
    {done > 0 && done === keys.length && <MdCheckCircle aria-label="Complete" className="text-ok text-base" />}
    {done}/{keys.length}
  </span>;
}

function Empty({ children }) {
  return <p className={cn(panel, "px-5 py-8 text-center", hint)}>{children}</p>;
}

// Touch browsers don't consistently emit dblclick. Wait to open details
// until a second tap is ruled out. Keyboard activation remains immediate.
function useTap(onDouble, onSingle) {
  const pending = useRef(null);
  useEffect(() => () => clearTimeout(pending.current), []);
  return event => {
    if (event.detail === 0) {
      (onSingle || onDouble)();
    } else if (pending.current) {
      clearTimeout(pending.current);
      pending.current = null;
      onDouble();
    } else {
      pending.current = setTimeout(() => {
        pending.current = null;
        onSingle?.();
      }, 300);
    }
  };
}

function CheckRow({ task, done, toggle, name, detail, qty, image, color, code }) {
  return <button type="button" role="checkbox" aria-checked={done} onClick={toggle}
    className={cn("flex gap-3 items-center w-full text-left px-3 sm:px-4 py-3 min-h-14 hover:bg-surface-2",
      done && "bg-ok-bg/50")}>
    <Mark done={done} />
    {image && <img src={image} alt="" loading="lazy" className="w-10 h-10 object-cover rounded shrink-0" />}
    {code && <span className="font-mono text-sm font-semibold min-w-10 border-l-4 pl-2" style={{ borderColor: color }}>{code}</span>}
    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
      <span className="block font-medium">{name}</span>
      {detail && <span className={cn("block mt-0.5", secondary)}>{detail}</span>}
      {done && <CheckedBy task={task} />}
    </span>
    {qty && <span className="font-mono text-base font-semibold shrink-0">×{qty}</span>}
  </button>;
}

function KitLabel({ kit }) {
  return <span className="flex gap-2 items-center min-w-0">
    <span className="rounded-full w-2 h-2 shrink-0" style={{ background: kit.color }} />
    <span className="[overflow-wrap:anywhere]">{kit.name}</span>
  </span>;
}

function ShellInventory({ plan, tasks, checks, toggle }) {
  if (!plan.kits.length) return <Empty>No shells assigned to this show.</Empty>;
  return <div className="space-y-4">
    {plan.kits.map((kit, i) => <section className={panel} key={kit.id}>
      <header className="flex justify-between items-center gap-2 px-3 py-3 bg-surface-2">
        <div className="font-semibold"><KitLabel kit={kit} />
          <div className={cn(secondary, "mt-1")}>{totalUnits(kit.shells)} shells</div>
        </div>
        <Count keys={tasks.kits[i]} checks={checks} />
      </header>
      <div className={columns}>{kit.shells.map((shell, j) => {
        const key = tasks.kits[i][j];
        return <CheckRow key={key} task={key} code={shellLabel(shell.number)} color={kit.color}
          name={shell.description || (shell.number == null ? "Any shell" : "Shell " + shell.number)}
          qty={shell.qty} done={checks.has(key)} toggle={() => toggle(key)} />;
      })}</div>
    </section>)}
  </div>;
}

function GridCell({ task, cell, kit, links, done, onOpen, toggle }) {
  const tap = useTap(toggle, onOpen);
  return <button type="button" onClick={tap} aria-pressed={done} aria-label={[
    position(cell.pos), kit.name, shellLabel(cell.number), links.map(address).join(", "), done ? "Loaded" : "Unloaded",
  ].join(" ")}
    className={cn("touch-manipulation select-none border border-border rounded-md flex flex-col items-center justify-between gap-1 p-1.5 pb-5 text-center [overflow-wrap:anywhere] w-full hover:bg-surface-3",
      done ? "bg-ok-bg text-ok-fg" : "bg-surface-2")}
    style={{ borderTop: "3px solid " + kit.color }}>
    <span className="flex items-center justify-between text-xs text-fg-secondary w-full font-mono">
      {position(cell.pos)}{done && <MdCheckCircle className="text-base text-ok" />}
    </span>
    <span className="font-medium text-xs sm:text-sm leading-tight">{kit.name}</span>
    <strong className="font-mono text-sm sm:text-base">{shellLabel(cell.number)}</strong>
    {done && <CheckedBy task={task} />}
  </button>;
}

// Measure after wrapping kit names and whenever a row resizes. Keep the
// paths entirely in the space below labels and in the column gutters.
function FuseOverlay({ rack, container }) {
  const [nodes, setNodes] = useState(new Map());
  useEffect(() => {
    const root = container.current;
    if (!root) return;
    function measure() {
      const bounds = root.getBoundingClientRect();
      const result = new Map();
      root.querySelectorAll("[data-grid-pos]").forEach(el => {
        const rect = el.getBoundingClientRect();
        const left = rect.left - bounds.left;
        result.set(el.dataset.gridPos, { x: left + rect.width / 2, y: rect.bottom - bounds.top - 10, edge: left - 3 });
      });
      setNodes(result);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    measure();
    return () => observer.disconnect();
  }, [container, rack]);
  return <svg aria-hidden className="absolute inset-0 w-full h-full overflow-visible pointer-events-none">
    {rack.links.map((link, i) => {
      const points = link.positions.map(pos => nodes.get(pos));
      if (points.length < 2 || points.some(p => !p)) return null;
      const path = points.map((p, j) => {
        const last = points[j - 1];
        if (!last) return "M " + p.x + " " + p.y;
        return (p.y === last.y ? "" : " H " + p.edge + " V " + p.y) + " H " + p.x;
      }).join("");
      const color = link.color || "#b1c6e2";
      return <g key={i} fill="none" strokeLinejoin="round">
        <path d={path} stroke="#070a10" strokeWidth={6} />
        <path d={path} stroke={color} strokeWidth={3} />
        {points.map((p, j) => <circle key={j} cx={p.x} cy={p.y} r={4}
          strokeWidth={2} stroke={color} fill={j ? "#10141c" : color} />)}
      </g>;
    })}
  </svg>;
}

function Rack({ rack, plan, keys, checks, toggle }) {
  const [selected, setSelected] = useState(null);
  const container = useRef(null);
  const grid = new Map(rack.cells.map((cell, i) => {
    const kit = plan.kits.find(k => k.id === cell.kit);
    const links = rack.links.filter(link => link.positions.includes(cell.pos));
    return [cell.pos, { cell, kit, links, task: keys[i] }];
  }));
  const active = grid.get(selected);
  if (!grid.size) return <Empty>No positions assigned to this rack in the staged show.</Empty>;
  return <section className="min-w-0 space-y-3">
    <header className="flex flex-wrap items-center gap-3">
      <span>Shells</span><Count keys={keys.slice(0, grid.size)} checks={checks} />
      <span className="ml-3">Fuses & cues</span><Count keys={keys.slice(grid.size)} checks={checks} />
    </header>
    <p className={hint}>Tap a shell for details. Double-tap to load or undo. Check each connection below its run.</p>
    <div className="overflow-x-auto py-1 px-1">
      <div ref={container} className="relative flex flex-col gap-3" style={{ minWidth: rack.cols * 82 - 6, maxWidth: rack.cols * 152 }}>
        {Array.from({ length: rack.rows }, (_, row) => {
          const template = { gridTemplateColumns: "repeat(" + rack.cols + ",minmax(0,1fr))" };
          const spans = rowConnections(rack, row);
          return <div key={row} className="space-y-1">
            <div className="grid gap-1.5" style={template}>
              {Array.from({ length: rack.cols }, (_, col) => {
                const pos = col + "_" + row;
                const entry = grid.get(pos);
                return <div key={pos} className="flex min-w-0 before:pt-[100%]" data-grid-pos={pos}>
                  {entry ? <GridCell {...entry} done={checks.has(entry.task)}
                    onOpen={() => setSelected(pos)} toggle={() => toggle(entry.task)} />
                    : <span className="w-full rounded-md border border-dashed border-border-subtle text-xs text-fg-muted p-1.5 font-mono">{position(pos)}</span>}
                </div>;
              })}
            </div>
            {!!spans.length && <div className="grid gap-1.5" style={template}>
              {spans.map(({ link, index, first, last }, i) => {
                const task = keys[grid.size + index];
                const done = checks.has(task);
                return <button type="button" key={i} role="checkbox" aria-checked={done} onClick={() => toggle(task)}
                  className={cn("min-h-11 px-1.5 py-1 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 rounded text-xs sm:text-sm border border-border-subtle hover:bg-surface-3",
                    done ? "bg-ok-bg text-ok-fg" : "bg-surface-1")}
                  style={{ gridColumn: (first + 1) + " / " + (last + 2) }}>
                  <Mark done={done} /><strong className="font-mono">{address(link)}</strong>
                  <span>{[link.title, link.length].filter(Boolean).join(" · ")}</span>
                  {done && <CheckedBy task={task} />}
                </button>;
              })}
            </div>}
          </div>;
        })}
        <FuseOverlay rack={rack} container={container} />
      </div>
    </div>
    {active && <Modal isOpen title={rack.name + " · " + position(selected)} onClose={() => setSelected(null)}
      footer={<Button variant="primary" size="lg" onClick={() => { toggle(active.task); setSelected(null); }}>
        {checks.has(active.task) ? "Undo loaded" : "Mark loaded"}
      </Button>}>
      <div className="space-y-3 [overflow-wrap:anywhere]">
        <KitLabel kit={active.kit} />
        <CheckedBy task={active.task} />
        <strong className="block">{shellLabel(active.cell.number)} {active.kit.shells.find(s => s.number === active.cell.number)?.description}</strong>
        {active.links.map((link, i) => <div key={i}>
          <p>{connectionLabel(link)}</p>
          <p className={hint}>{plan.receivers.find(r => r.id === link.zone)?.label} {link.positions.map(position).join(" → ")}</p>
        </div>)}
        <p className={hint}>Grid ({selected.replace("_", ", ")}) · {checks.has(active.task) ? "Loaded" : "Unloaded"}</p>
      </div>
    </Modal>}
  </section>;
}

function CueRow({ task, cue, done, toggle, inventory }) {
  const tap = useTap(toggle);
  return <div className={cn("flex items-center gap-2 touch-manipulation select-none", done && "bg-ok-bg/50")}>
    <button type="button" className="flex-1 flex items-center text-left min-w-0 gap-3 px-3 sm:px-4 py-3" onClick={tap} aria-pressed={done}>
      <span className="font-mono font-semibold min-w-10 text-base">C{cue.target}</span>
      <span className="space-y-2 min-w-0 flex-1 [overflow-wrap:anywhere]">
        {cue.items.map((item, i) => <span key={i} className="flex items-center gap-2">
          {inventory[item.itemId]?.image && <img className="shrink-0 w-9 h-9 rounded object-cover" alt="" src={inventory[item.itemId].image} />}
          <span>
            <span className="block font-medium">{item.name}{item.qty > 1 && " ×" + item.qty}</span>
            <span className={secondary}>{item.detail}</span>
          </span>
        </span>)}
        {done && <CheckedBy task={task} />}
      </span>
    </button>
    <button type="button" className="w-12 h-12 grid place-items-center" role="checkbox" aria-checked={done}
      aria-label={"Cue " + cue.target} onClick={toggle}><Mark done={done} /></button>
  </div>;
}

function assignedText({ cues, lights = [], slots }) {
  if (lights.length) return lights.length + (lights.length === 1 ? " light" : " lights");
  return cues.length + " assigned" + (slots ? " of " + slots : "");
}

function Receivers({ plan, tasks, checks, toggle, inventory }) {
  const [open, setOpen] = useState(null);
  const [query, setQuery] = useState("");
  const term = query.trim().toLowerCase();
  const matches = plan.receivers.map(receiver => {
    const all = (receiver.id + " " + receiver.label).toLowerCase().includes(term);
    return [
      ...receiver.cues.map(cue => all || String(cue.target) === term ||
        cue.items.some(item => (item.name + " " + item.detail).toLowerCase().includes(term))),
      ...(receiver.lights || []).map(light => all || String(light.address) === term ||
        (light.name + " " + light.detail).toLowerCase().includes(term)),
    ];
  });
  if (!plan.receivers.length) return <Empty>No cues or lights assigned to receivers.</Empty>;
  return <div className="space-y-3">
    <input type="search" placeholder="Find a receiver, item, cue or light" aria-label="Find a receiver, item, cue or light"
      className="bg-surface-1 border border-border rounded w-full max-w-md py-2.5 px-3"
      value={query} onChange={event => setQuery(event.target.value)} />
    {plan.receivers.map((receiver, i) => {
      const keys = tasks.receivers[i];
      if (!matches[i].some(Boolean)) return null;
      const expanded = open === i || !!term;
      return <section className={panel} key={receiver.id}>
        <button type="button" aria-expanded={expanded} onClick={() => { setQuery(""); setOpen(expanded ? null : i); }}
          className="w-full text-left flex items-center gap-3 bg-surface-2 p-3 sm:px-4 hover:bg-surface-3">
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <strong>{receiver.label || receiver.id}</strong>
            <span className={cn(secondary, "block")}>{receiver.label && receiver.label !== receiver.id && receiver.id + " · "}{assignedText(receiver)}</span>
          </span>
          <Count keys={keys} checks={checks} />
          <MdExpandMore className={cn("text-xl", expanded && "rotate-180")} />
        </button>
        {expanded && <>
          <p className={cn(secondary, "p-3")}>{receiver.lights?.length
            ? "Set each light to this address and mode in its own menu, then check it off."
            : "Double-tap a cue or tap its checkbox to check or undo."}</p>
          <div className={columns}>{receiver.cues.map((cue, j) => matches[i][j] && <CueRow key={keys[j]} task={keys[j]} cue={cue}
            done={checks.has(keys[j])} toggle={() => toggle(keys[j])} inventory={inventory} />)}
          {(receiver.lights || []).map((light, n) => {
            const j = receiver.cues.length + n;
            return matches[i][j] && <CheckRow key={keys[j]} task={keys[j]} code={light.address} color="rgb(var(--accent))"
              name={light.name} detail={light.detail} done={checks.has(keys[j])} toggle={() => toggle(keys[j])} />;
          })}</div>
        </>}
      </section>;
    })}
    {!matches.some(rows => rows.some(Boolean)) && <Empty>No matching receivers, cues or lights.</Empty>}
  </div>;
}

function readProgress(key, revision) {
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (saved?.revision === revision) return new Set(saved.checked);
  } catch { /* Storage can be unavailable on private devices. */ }
  return new Set();
}

export default function LoadoutChecklist({ plan, inventory, showId, revision, name }) {
  const storage = "byh.loadout.v1." + showId;
  const [checks, setChecks] = useState(() => new Set());
  useEffect(() => { setChecks(readProgress(storage, revision)); }, [storage, revision]);
  const [temporary, setTemporary] = useState(false);
  function save(next) {
    setChecks(next);
    try {
      localStorage.setItem(storage, JSON.stringify({ revision, checked: [...next] }));
      setTemporary(false);
    } catch { setTemporary(true); }
  }
  function toggle(key) {
    const next = new Set(checks);
    if (!next.delete(key)) next.add(key);
    save(next);
  }
  return <>
    <HelperSession {...{ plan, showId, revision, name, checks, save }} />
    <ChecklistView {...{ plan, inventory, checks, toggle }} />
    <div className="flex justify-between items-center gap-2 mt-4">
      <span className={secondary}>{temporary ? "Storage unavailable. Checks last until you leave this view." : "Checks are saved on this device."}</span>
      <Button size="sm" variant="ghost" leading={<MdRestartAlt />} disabled={!checks.size}
        onClick={async () => { if (await asyncConfirm("Clear all checks for this show on this device?")) save(new Set()); }}>
        Reset checks
      </Button>
    </div>
  </>;
}

export function ChecklistView({ plan, inventory = {}, checks, toggle, attribution, clockOffset = 0 }) {
  const tabs = useRef(null);
  const [stage, setStage] = useState(0);
  function top() {
    const main = tabs.current.closest("main");
    if (main) main.scrollTop = 0;
  }
  const [rack, setRack] = useState(-1);
  const tasks = useMemo(() => checklist(plan), [plan]);
  const common = { plan, tasks, checks, toggle, inventory };
  const stages = ["Inventory", "Racks", "Receivers"];
  const keys = tasks.stages[stage];
  const subTabs = [{ name: "Shell inventory", keys: tasks.kits.flat() },
    ...plan.racks.map((r, i) => ({ name: r.name, keys: tasks.racks[i] }))];
  const subTasks = subTabs[rack + 1].keys;
  return <LiveLabels checks={attribution} clockOffset={clockOffset}>
    <div ref={tabs} className="sticky top-0 z-10 bg-surface-base pt-2">
      <div className="grid grid-cols-3 border-b border-border-subtle">
        {stages.map((label, i) => <button type="button" key={label} aria-pressed={stage === i}
          onClick={() => { setStage(i); top(); }} className={cn("flex flex-col sm:flex-row sm:justify-center items-center gap-1 sm:gap-3 border-b-2 py-3 font-semibold text-sm sm:text-base",
            stage === i ? "bg-accent/10 border-accent text-fg-primary" : "border-transparent text-fg-secondary hover:bg-surface-1")}>
          {label}<Count keys={tasks.stages[i]} checks={checks} />
        </button>)}
      </div>
      {stage === 1 && <div className="flex gap-2 overflow-x-auto pt-3 pb-1">
        {subTabs.map((sub, i) => <button type="button" key={i} aria-pressed={rack === i - 1}
          className={cn("shrink-0 flex gap-2 items-center px-3 py-2.5 rounded border",
            rack === i - 1 ? "border-accent bg-surface-3" : "border-border-subtle bg-surface-1")}
          onClick={() => { setRack(i - 1); top(); }}>{sub.name}<Count keys={sub.keys} checks={checks} /></button>)}
      </div>}
    </div>
    {plan.warnings.length > 0 && <div role="status" className="my-3 rounded border border-warn/40 bg-warn-bg p-3 text-warn-fg">
      {plan.warnings.map(w => <p key={w}>{w}</p>)}
    </div>}
    <div className="flex items-center justify-between gap-2 py-4 flex-wrap">
      <h2 className={title}>{stage === 0 ? "Items to pack" : stage === 1 ? subTabs[rack + 1].name : "Receiver assignments"}</h2>
      <span className={hint}>{(stage === 1 ? subTasks : keys).filter(k => !checks.has(k)).length} remaining</span>
    </div>
    {stage === 0 && (plan.inventory.length ? <div className={cn(columns, "border border-border-subtle rounded-md overflow-hidden")}>
      {plan.inventory.map((item, i) => <CheckRow key={i} task={keys[i]} {...item} image={inventory[item.itemId]?.image}
        done={checks.has(keys[i])} toggle={() => toggle(keys[i])} />)}
    </div> : <Empty>No items to pack.</Empty>)}
    {stage === 1 && (rack < 0 ? <ShellInventory {...common} /> :
      <Rack key={rack} {...common} rack={plan.racks[rack]} keys={tasks.racks[rack]} />)}
    {stage === 2 && <Receivers {...common} />}
  </LiveLabels>;
}
