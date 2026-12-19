import { useEffect, useId, useRef, useState } from "react";
import { MdCloudDone, MdLogout } from "react-icons/md";
import { Button, Card, IconButton } from "@/design";
import useCloudSyncStore from "@/store/useCloudSyncStore";

export default function CloudSyncButton() {
  const { status, refreshStatus } = useCloudSyncStore();

  useEffect(() => {
    refreshStatus();
    window.addEventListener("focus", refreshStatus);
    return () => window.removeEventListener("focus", refreshStatus);
  }, [refreshStatus]);

  if (!status?.connected) return null;
  return <AccountMenu key={status.email} email={status.email} />;
}

function AccountMenu({ email }) {
  const { pending, logout } = useCloudSyncStore();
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
        label={email ? `Cloud connected as ${email}` : "Cloud connected"}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen(!open)}
        className="aria-expanded:bg-surface-3"
      >
        <MdCloudDone className="text-xl text-ok" aria-hidden />
      </IconButton>
      {open && (
        <Card id={panelId} tone="raised" padding="sm"
          className="absolute right-0 top-full mt-2 w-60 max-w-[90vw] space-y-3">
          <div>
            <div className="eyebrow">Cloud connected</div>
            {email && <div className="mt-1 select-text break-words text-sm">{email}</div>}
          </div>
          {error && <p role="alert" className="text-sm text-danger-fg">{error}</p>}
          <Button
            className="w-full"
            leading={<MdLogout />}
            disabled={!!pending}
            loading={pending === "logout"}
            onClick={handleLogout}
          >
            Log out
          </Button>
        </Card>
      )}
    </div>
  );
}
