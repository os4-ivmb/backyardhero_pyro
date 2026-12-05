import { useEffect, useMemo, useRef } from 'react';
import axios from 'axios';
import useAppStore from '@/store/useAppStore';
import { HARDWARE } from '@/util/clientEnv';
import { showReceiverScopeIdents } from '@/util/showReceivers';

// Tell the daemon which receivers to track whenever the staged show
// changes: the staged show's receivers, or null (every enabled receiver)
// once the operator unstages. Without it the dongle polls -- and repeats
// every stop to -- each of the system's receivers, and the unpowered ones
// fill its command queue with retries.
//
// Mounted once at the app root. On page load with nothing staged it sends
// nothing, so opening the app on a second device doesn't clear the scope
// another device set; the daemon persists the scope across restarts.
export default function useReceiverScopeSync() {
  const stagedShow = useAppStore((s) => s.stagedShow);
  const stagedShowId = useAppStore((s) => s.stagedShowId);
  const lastSentRef = useRef(undefined);

  const idents = useMemo(
    () => (stagedShowId ? showReceiverScopeIdents(stagedShow) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stagedShowId, stagedShow?.id, stagedShow?.showReceivers, stagedShow?.items]
  );

  useEffect(() => {
    if (!HARDWARE) return;
    // A persisted staged id whose show hasn't hydrated yet: wait for it
    // rather than sending a scope we can't compute.
    if (stagedShowId && stagedShow?.id !== stagedShowId) return;
    const key = stagedShowId ? JSON.stringify([stagedShowId, idents]) : 'none';
    if (lastSentRef.current === undefined && key === 'none') {
      lastSentRef.current = key;
      return;
    }
    if (lastSentRef.current === key) return;
    lastSentRef.current = key;
    axios
      .post('/api/system/cmd_daemon', {
        type: 'set_receiver_scope',
        idents,
        show_id: Number.isInteger(stagedShowId) ? stagedShowId : null,
      })
      .catch((e) => {
        console.warn('set_receiver_scope failed:', e?.response?.data?.error || e?.message);
      });
  }, [stagedShowId, stagedShow?.id, idents]);
}
