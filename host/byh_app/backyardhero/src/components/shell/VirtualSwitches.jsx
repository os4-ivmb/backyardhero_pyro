import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { MdExpandLess, MdExpandMore, MdLock, MdLockOpen, MdWarningAmber } from "react-icons/md";

import { Button, cn, inputClass } from "@/design";
import { isLockPassword, MAX_LOCK_PASSWORD, rememberedLockPassword } from "@/util/virtualSwitches";
import useVirtualSwitches from "./useVirtualSwitches";

// ---------------------------------------------------------------------------
// Virtual Show start / Arm / Manual fire switches for a switchless Omni base.
//
//   VirtualSwitchFooter   desktop footer. One bordered group that collapses to
//                         a "Switches" button when the row has no room for it.
//   VirtualSwitchList     the same controls as rows, for the collapsed panel
//                         and the mobile status sheet.
//   VirtualSwitchSummary  "Switches" + lock state + override / ground markers.
//
// The daemon enforces all of this (pc_daemon/virtual_switches.py). Show
// details -> Status stays the read-only diagnostic view.
// ---------------------------------------------------------------------------

const GROUND_WARNING = "Ground no longer confirmed";
const POPOVER = "absolute bottom-full rounded-md border border-border bg-surface-2 shadow-e3 z-50";

// Panels opened from the footer row clear the 32px override banner above it.
const aboveFooter = (view) => cn("right-0", view.inputs.some((i) => i.overridden) ? "mb-10" : "mb-2");

function LockIcon({ locked, className }) {
  const Icon = locked ? MdLock : MdLockOpen;
  return <Icon className={className} aria-hidden />;
}

function PasswordForm({ mode, session, onSubmit, onClose, returnFocusRef, className }) {
  const locking = mode === "lock";
  const id = useId();
  const inputRef = useRef(null);
  // Only the Lock prompt is ever prefilled.
  const [password, setPassword] = useState(() => (locking ? rememberedLockPassword(session) : ""));
  const [remember, setRemember] = useState(() => locking && !!rememberedLockPassword(session));
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    inputRef.current?.focus();
    return () => {
      // Focus falls back to <body> when the focused field is removed. Leave
      // it alone if the operator has already moved on.
      if (!document.activeElement || document.activeElement === document.body) {
        returnFocusRef.current?.focus();
      }
    };
  }, [returnFocusRef]);

  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;
    if (!isLockPassword(password)) {
      setError("Enter a password.");
      inputRef.current?.focus();
      return;
    }
    setError(null);
    setBusy(true);
    const result = await onSubmit(password, remember);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      if (!locking) setPassword("");
      inputRef.current?.focus();
    }
  };

  return (
    <form
      role="dialog"
      aria-label={locking ? "Lock virtual switches" : "Unlock virtual switches"}
      onSubmit={submit}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
      className={cn(POPOVER, "p-3 space-y-2.5 text-left", className)}
    >
      <label htmlFor={`${id}-password`} className="block text-sm font-medium text-fg-primary">
        {locking ? "Set password" : "Enter password"}
      </label>
      <input
        ref={inputRef}
        id={`${id}-password`}
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        readOnly={busy}
        maxLength={MAX_LOCK_PASSWORD}
        // "new-password" keeps browsers from filling in a saved one.
        autoComplete="new-password"
        data-1p-ignore=""
        data-lpignore="true"
        aria-invalid={!!error}
        aria-describedby={error ? `${id}-error` : undefined}
        className={cn(inputClass, "w-full")}
      />
      {error ? (
        <p id={`${id}-error`} role="alert" className="text-xs text-danger-fg">{error}</p>
      ) : null}
      {locking ? (
        <label className="flex items-center gap-2 text-xs text-fg-secondary cursor-pointer">
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
            className="h-4 w-4 accent-accent"
          />
          Use this password for future locks
        </label>
      ) : null}
      <div className="flex justify-end gap-2 pt-0.5">
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
        <Button type="submit" size="sm" variant="primary" disabled={busy}>
          {locking ? "Lock switches" : "Unlock switches"}
        </Button>
      </div>
    </form>
  );
}

function Notice({ children, className }) {
  return (
    <p role="alert" className={cn(POPOVER, "px-3 py-2 text-xs text-warn-fg", className)}>
      {children}
    </p>
  );
}

// Tiny track that says "this is a switch" without a second text label.
function Track({ value, large }) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative shrink-0 rounded-full border",
        large ? "h-5 w-9" : "h-2.5 w-[18px]",
        value ? "bg-armed border-armed" : "bg-surface-inset border-border-strong",
        value === null && "border-dashed",
      )}
    >
      {value === null ? null : (
        <span
          className={cn(
            "absolute top-1/2 -translate-y-1/2 rounded-full bg-fg-primary",
            large ? "h-3.5 w-3.5" : "h-1.5 w-1.5",
            value ? "right-0.5" : "left-0.5",
          )}
        />
      )}
    </span>
  );
}

// One control, drawn as a footer cell or a list row. It stays focusable when
// unavailable so the reason can be read out.
function SwitchControl({ input, busy, onToggle, row }) {
  const unavailable = !!input.reason;
  const known = input.value !== null;
  const label = [
    known ? input.label : `${input.label}, ${input.valueLabel}`,
    input.reason,
  ].filter(Boolean).join(". ");
  const value = (
    <span
      className={cn(
        "font-medium",
        input.value === true ? "text-armed-fg" : known ? "text-fg-primary" : "text-warn-fg",
      )}
    >
      {input.valueLabel}
    </span>
  );
  return (
    <button
      type="button"
      role={known ? "switch" : undefined}
      aria-checked={known ? input.value : undefined}
      aria-label={label}
      aria-disabled={unavailable || busy}
      aria-busy={busy}
      title={input.reason || undefined}
      onClick={() => onToggle(input)}
      className={cn(
        "transition-colors text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent",
        row
          ? "w-full min-h-[44px] flex items-center gap-3 px-3"
          : "h-full min-w-[72px] flex flex-col justify-center px-2.5 whitespace-nowrap",
        unavailable ? "cursor-not-allowed" : "hover:bg-surface-3",
        busy && "cursor-progress",
      )}
    >
      {row ? (
        <>
          <span className="min-w-0 flex-1 text-sm text-fg-secondary">
            {input.label}
            {input.overridden ? <span className="block text-xs text-armed-fg">Settings override</span> : null}
          </span>
          <span className={cn("flex items-center gap-2 text-sm", (unavailable || busy) && "opacity-70")}>
            {value}
            <Track value={input.value} large />
          </span>
        </>
      ) : (
        <>
          <span className="eyebrow leading-tight">{input.label}</span>
          <span className="flex items-center gap-1.5 text-xs">
            <span className={cn("flex items-center gap-1.5", (unavailable || busy) && "opacity-70")}>
              <Track value={input.value} />
              {value}
            </span>
            {input.overridden ? <span className="text-2xs text-armed-fg">Override</span> : null}
          </span>
        </>
      )}
    </button>
  );
}

function LockButton({ panel, buttonRef, className, children }) {
  const { locked } = panel.view;
  const label = locked === null
    ? "Lock state unknown. Waiting for the base"
    : locked ? "Unlock virtual switches" : "Lock virtual switches";
  return (
    <button
      ref={buttonRef}
      type="button"
      aria-label={label}
      title={label}
      aria-haspopup="dialog"
      aria-expanded={!!panel.form}
      aria-disabled={locked === null}
      onClick={panel.toggleForm}
      className={cn(
        "inline-flex items-center justify-center gap-1.5 transition-colors",
        "focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent",
        locked === null ? "text-fg-muted cursor-not-allowed" : "hover:bg-surface-3",
        locked ? "text-fg-primary" : "text-fg-secondary",
        className,
      )}
    >
      {children}
      <LockIcon locked={locked === true} className={cn("text-base", locked === null && "opacity-50")} />
    </button>
  );
}

// Password entry, or the last refusal, floating above the group.
function PanelPopover({ panel, className }) {
  const { view, form, notice } = panel;
  if (form) {
    return (
      <PasswordForm
        key={form}
        mode={form}
        session={view.session}
        onSubmit={panel.submitPassword}
        onClose={panel.closeForm}
        returnFocusRef={panel.lockButtonRef}
        className={className}
      />
    );
  }
  return notice ? <Notice className={className}>{notice}</Notice> : null;
}

function SwitchRows({ panel, popoverClassName }) {
  const { view } = panel;
  return (
    <div role="group" aria-label="Virtual switches">
      <PanelPopover panel={panel} className={popoverClassName} />
      <div className="flex items-center justify-between gap-2 pl-3 border-b border-border-subtle">
        <span className="text-sm font-medium text-fg-primary">Virtual switches</span>
        <LockButton panel={panel} buttonRef={panel.lockButtonRef} className="min-h-[44px] px-3 text-xs">
          {view.locked === null ? "Unknown" : view.locked ? "Locked" : "Unlocked"}
        </LockButton>
      </div>
      {view.groundConfirmed ? null : (
        <p role="status" className="flex items-center gap-1.5 px-3 py-2 text-xs text-warn-fg border-b border-border-subtle">
          <MdWarningAmber className="text-base shrink-0" aria-hidden /> {GROUND_WARNING}
        </p>
      )}
      <div className="divide-y divide-border-subtle">
        {view.inputs.map((input) => (
          <SwitchControl key={input.key} row input={input} busy={!!panel.busy[input.key]} onToggle={panel.toggle} />
        ))}
      </div>
    </div>
  );
}

export function VirtualSwitchSummary({ view, className }) {
  const overridden = view.inputs.some((i) => i.overridden);
  const state = view.locked === null ? "lock state unknown" : view.locked ? "locked" : "unlocked";
  return (
    <span className={cn("inline-flex items-center gap-1 whitespace-nowrap", className)}>
      {view.groundConfirmed ? null : (
        <MdWarningAmber className="text-base text-warn shrink-0" role="img" aria-label={GROUND_WARNING} title={GROUND_WARNING} />
      )}
      <span className="font-medium">Switches</span>
      {overridden ? (
        <span
          role="img"
          aria-label="Settings override active"
          title="Settings override active"
          className="h-1.5 w-1.5 rounded-full bg-armed shrink-0"
        />
      ) : null}
      <LockIcon locked={view.locked === true} className={cn("text-sm shrink-0", view.locked === null && "opacity-50")} />
      <span className="sr-only">{state}</span>
    </span>
  );
}

/** The controls as rows, always visible (mobile status sheet). Nothing here is
 * positioned, so password entry opens above the whole status bar, banner
 * included, rather than over it. */
export function VirtualSwitchList({ fw, live, className }) {
  const panel = useVirtualSwitches(fw, live);
  if (!panel.view) return null;
  return (
    <div className={cn("rounded-md border border-border-subtle bg-surface-1", className)}>
      <SwitchRows panel={panel} popoverClassName="inset-x-2 mb-2" />
    </div>
  );
}

export function VirtualSwitchFooter({ fw, live }) {
  const panel = useVirtualSwitches(fw, live);
  const { view } = panel;
  const present = !!view;
  const slotRef = useRef(null);
  const groupRef = useRef(null);
  const summaryRef = useRef(null);
  const [collapsed, setCollapsed] = useState(false);
  const [open, setOpen] = useState(false);

  // The slot takes whatever width the other status items leave. The full
  // group is positioned out of flow, so it can be measured while hidden and
  // never squeezes its neighbours.
  useLayoutEffect(() => {
    if (!present) return undefined;
    const measure = () => {
      if (!slotRef.current || !groupRef.current) return;
      setCollapsed(groupRef.current.offsetWidth > slotRef.current.clientWidth);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(slotRef.current);
    observer.observe(groupRef.current);
    measure();
    return () => observer.disconnect();
  }, [present]);

  useEffect(() => {
    if (!collapsed || !present) setOpen(false);
  }, [collapsed, present]);

  if (!view) return null;
  return (
    <>
      <div className="h-6 w-px bg-border-subtle shrink-0" aria-hidden />
      <div ref={slotRef} className="relative flex-1 min-w-[104px] h-9">
        {/* Clipped while hidden, or it would widen the page. */}
        <div className={collapsed ? "absolute inset-0 overflow-hidden" : "contents"}>
          <div
            ref={groupRef}
            role="group"
            aria-label="Virtual switches"
            inert={collapsed}
            className={cn(
              "absolute left-0 top-0 h-9 w-max flex items-stretch rounded-sm border border-border-subtle divide-x divide-border-subtle",
              collapsed && "invisible",
            )}
          >
            {view.groundConfirmed ? null : (
              <span role="status" className="flex items-center gap-1.5 px-2 text-2xs text-warn-fg">
                <MdWarningAmber className="text-base shrink-0" aria-hidden />
                <span className="w-[100px] leading-tight">{GROUND_WARNING}</span>
              </span>
            )}
            {view.inputs.map((input) => (
              <SwitchControl key={input.key} input={input} busy={!!panel.busy[input.key]} onToggle={panel.toggle} />
            ))}
            <LockButton panel={panel} buttonRef={collapsed ? null : panel.lockButtonRef} className="w-9 shrink-0" />
            {collapsed ? null : <PanelPopover panel={panel} className={cn("w-72", aboveFooter(view))} />}
          </div>
        </div>

        {collapsed ? (
          <div
            className="relative inline-block"
            onKeyDown={(e) => {
              if (e.key !== "Escape" || !open) return;
              setOpen(false);
              summaryRef.current?.focus();
            }}
          >
            <button
              ref={summaryRef}
              type="button"
              aria-expanded={open}
              onClick={() => setOpen((v) => !v)}
              className="h-9 inline-flex items-center gap-0.5 px-2 rounded-sm border border-border-subtle text-xs text-fg-secondary hover:bg-surface-3 hover:text-fg-primary transition-colors"
            >
              <VirtualSwitchSummary view={view} />
              {open ? <MdExpandMore aria-hidden /> : <MdExpandLess aria-hidden />}
            </button>
            {open ? (
              <div className={cn(POPOVER, "w-72", aboveFooter(view))}>
                <SwitchRows panel={panel} popoverClassName="inset-x-0 mb-2" />
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </>
  );
}
