import axios from 'axios';
import useStateAppStore from '@/store/useStateAppStore';

// Longer than the daemon's 5s command age limit, so a command reported here as
// unanswered can no longer take effect afterwards.
const RESULT_TIMEOUT_MS = 6000;

const waitForResult = (cmdId, session) => new Promise((resolve) => {
  let timer = null;
  let unsubscribe = null;
  const finish = (ok, error = null) => {
    clearTimeout(timer);
    unsubscribe();
    resolve({ ok, error });
  };
  const check = ({ stateData }) => {
    const panel = stateData?.fw_state?.virtual_switches;
    const result = panel?.results?.find((r) => r.cmd_id === cmdId);
    if (result) finish(result.ok, result.error);
    else if (panel && panel.session !== session) {
      finish(false, 'The base connection changed. Check the switches and try again.');
    }
  };
  unsubscribe = useStateAppStore.subscribe(check);
  timer = setTimeout(
    () => finish(false, 'No response from the base. Check the switches and try again.'),
    RESULT_TIMEOUT_MS,
  );
  check(useStateAppStore.getState());
});

/** Send one virtual-switch command and wait for the daemon's own answer.
 * Nothing is queued or retried. Resolves to { ok, error }. */
export async function sendVirtualSwitchCommand(command) {
  let cmdId;
  try {
    const { data } = await axios.post('/api/system/cmd_daemon', command);
    cmdId = data.cmd_id;
  } catch (err) {
    return { ok: false, error: err?.response?.data?.error || 'Could not reach the host. Nothing was changed.' };
  }
  return waitForResult(cmdId, command.session);
}
