import { useEffect, useId, useRef, useState } from "react";
import { MdCloudDone, MdCloudOff, MdLogout } from "react-icons/md";
import { Button, Card, IconButton } from "@/design";
import CloudSignInForm from "@/components/settings/CloudSignInForm";
import useCloudSyncStore from "@/store/useCloudSyncStore";

export default function CloudSyncButton() {
  const { status, refreshStatus } = useCloudSyncStore();

  useEffect(() => {
    function check() {
      if (!document.hidden) refreshStatus();
    }
    check();
    const timer = window.setInterval(() => {
      const { status } = useCloudSyncStore.getState();
      if (!status || status.connected || status.unavailable) check();
    }, 60000);
    window.addEventListener("focus", check);
    window.addEventListener("online", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
      window.removeEventListener("online", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [refreshStatus]);

  if (!status?.connected && !status?.reauth && !status?.unavailable) return null;
  return <AccountMenu key={status.email} status={status} />;
}

function AccountMenu({ status }) {
  const { pending, logout, refreshStatus } = useCloudSyncStore();
  const { email, reauth, unavailable } = status;
  const label = reauth ? "Cloud session expired. Sign in again" : unavailable ? "Cloud unavailable" :
    email ? `Cloud connected as ${email}` : "Cloud connected";
  const [open, setOpen] = useState(false);
  const [error, setError] = useState(null);
  const container = useRef(null);
  const trigger = useRef(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const dismiss = (event) => {
      if (!container.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("focusin", dismiss, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("focusin", dismiss, true);
    };
  }, [open]);

  async function handleLogout() {
    setError(null);
    try {
      await logout();
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <div
      ref={container}
      className="relative shrink-0"
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.stopPropagation();
          setOpen(false);
          trigger.current.focus();
        }
      }}
    >
      <IconButton
        ref={trigger}
        label={label}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen(!open)}
        className={reauth ? "!w-auto px-2 gap-1 bg-warn/10" : "aria-expanded:bg-surface-3"}
      >
        {status.connected ? <MdCloudDone className="text-xl text-ok" aria-hidden /> :
          <MdCloudOff className="text-xl text-warn-fg" aria-hidden />}
        {reauth && <span className="text-xs text-warn-fg font-medium">Sign in again</span>}
      </IconButton>
      {open && (
        <Card id={panelId} tone="raised" padding="sm"
          className="absolute right-0 top-full mt-2 w-72 max-w-[90vw] max-h-[80dvh] overflow-y-auto space-y-3">
          <div>
            <div className="eyebrow">{reauth ? "Contributor Hub" : unavailable ? "Cloud unavailable" : "Cloud connected"}</div>
            {!reauth && email && <div className="mt-1 select-text break-words text-sm">{email}</div>}
          </div>
          {reauth && <CloudSignInForm onSuccess={() => setOpen(false)} />}
          {unavailable && <>
            <p role="status" className="text-sm text-warn-fg">Couldn’t verify your cloud session. Your login is saved.</p>
            <Button className="w-full" disabled={!!pending} onClick={refreshStatus}>Retry</Button>
          </>}
          {error && <p role="alert" className="text-sm text-danger-fg">{error}</p>}
          <Button
            className="w-full"
            leading={<MdLogout />}
            disabled={!!pending}
            loading={pending === "logout"}
            onClick={handleLogout}
          >
            {reauth ? "Forget account" : "Log out"}
          </Button>
        </Card>
      )}
    </div>
  );
}
