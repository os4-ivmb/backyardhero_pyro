import axios from 'axios';
import useStateAppStore from '@/store/useStateAppStore';

const ANSWER_TIMEOUT_MS = 4000;

const waitForAnswer = (cmdId) => new Promise((resolve) => {
  let timer = null;
  let unsubscribe = null;
  const check = ({ stateData }) => {
    const ack = stateData?.fw_state?.last_command_ack;
    if (ack?.cmd_id !== cmdId) return;
    clearTimeout(timer);
    unsubscribe();
    resolve(ack.ok === false ? ack.error || 'The base refused it.' : null);
  };
  unsubscribe = useStateAppStore.subscribe(check);
  // Only the newest answer is published, so another command can hide this
  // one. Problems also reach the error log, so silence is not shown as one.
  timer = setTimeout(() => { unsubscribe(); resolve(null); }, ANSWER_TIMEOUT_MS);
  check(useStateAppStore.getState());
});

/** Send a dmx_* command. Resolves to an error message, or null. */
export async function sendDmx(command) {
  try {
    const { data } = await axios.post('/api/system/cmd_daemon', command);
    return await waitForAnswer(data.cmd_id);
  } catch (err) {
    return err?.response?.data?.error || 'Could not reach the host.';
  }
}

/** Raw levels for a dragged slider: about ten a second, always ending on the
 *  newest value. `onError` gets a message or null. */
export function channelSender(onError) {
  let last = 0;
  let timer = null;
  let pending = null;
  const flush = () => {
    timer = null;
    last = Date.now();
    const command = pending;
    pending = null;
    sendDmx(command).then(onError);
  };
  return {
    send(receiver, channel, values, holdMs) {
      pending = { type: 'dmx_channels', receiver, channel, values, hold_ms: holdMs };
      if (!timer) timer = setTimeout(flush, Math.max(0, 100 - (Date.now() - last)));
    },
    stop() { clearTimeout(timer); timer = null; },
  };
}
