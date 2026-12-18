import React, { useEffect, useRef, useState } from "react";
import axios from "axios";
import { FiActivity, FiUpload } from "react-icons/fi";
import { Button } from "@/design";
import { PROFILE } from "@/util/clientEnv";
import { audioPeaks, waveformColumns } from "@/util/simulation/waveform";

async function readFile(file) {
  if (file.size > 96 * 1024 * 1024) throw new Error("Choose an audio file under 96 MB.");
  const context = new AudioContext({ sampleRate: 16000 });
  try {
    const decoded = await context.decodeAudioData(await file.arrayBuffer());
    if (decoded.duration > 3600) throw new Error("Choose an audio file up to one hour long.");
    return audioPeaks(decoded);
  } finally {
    await context.close();
  }
}

export function WaveformControls({ videoId, waveform, onChange }) {
  const cloud = PROFILE === "cloud";
  const picker = useRef(null);
  const request = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => () => request.current?.abort(), []);
  const load = async file => {
    const controller = new AbortController();
    request.current = controller;
    setError("");
    setBusy(true);
    try {
      const data = file ? await readFile(file) :
        (await axios.post("/api/inventory/video-waveform", { videoId }, { signal: controller.signal })).data;
      if (!controller.signal.aborted) onChange({ ...data, videoId, visible: true, filename: file?.name });
    } catch (err) {
      if (!controller.signal.aborted) setError(err.response?.data?.error ||
        (file ? "Choose a matching audio file the browser can decode, up to 96 MB and one hour." :
          "Couldn’t load YouTube audio. Try again or use a matching file."));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  const toggle = () => {
    setError("");
    if (waveform) onChange({ ...waveform, visible: !waveform.visible });
    else if (cloud) picker.current.click();
    else load();
  };
  return (
    <>
      <Button type="button" size="sm" variant="outline" leading={<FiActivity />} disabled={busy}
        aria-pressed={!!waveform?.visible} onClick={toggle}
        title={waveform?.filename || (waveform?.visible ? "Hide the audio waveform" :
          cloud ? "Choose the video's audio file" : "Show the YouTube audio on the effect timeline")}>
        {busy ? "Loading waveform…" : waveform?.visible ? "Hide waveform" :
          cloud && !waveform ? "Load waveform from file" : "Show waveform"}
      </Button>
      {waveform?.filename && !cloud && <Button type="button" size="xs" variant="ghost" disabled={busy}
        onClick={() => load()}>Use YouTube audio</Button>}
      {(!cloud || waveform) && <Button type="button" size="sm" variant="ghost" disabled={busy}
        title="Use a matching audio file from the beginning of the video" aria-label="Use a matching audio file"
        onClick={() => picker.current.click()}><FiUpload /></Button>}
      <input type="file" className="hidden" ref={picker} accept="audio/*,video/mp4,video/webm"
        aria-label="Matching audio file" onChange={e => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) load(file);
        }} />
      {error && <span role="alert" className="order-last w-full text-xs text-warn">{error}</span>}
    </>
  );
}

// The waveform only changes with the recording, alignment or ruler size.
// The playhead moves independently, so playback never rebuilds the paths.
export const VideoWaveform = React.memo(function VideoWaveform({ waveform, zero, duration, width }) {
  const count = Math.max(1, Math.floor(width / 2));
  const bars = waveformColumns(waveform, zero, duration, count);
  if (bars.every(v => v == null)) {
    return <span className="text-xs text-fg-secondary">Audio outside timeline. Adjust the video offset.</span>;
  }
  const max = Math.max(1, ...bars);
  let path = "";
  bars.forEach((peak, i) => {
    if (peak == null) return;
    const height = Math.max(0.6, 19 * peak / max);
    path += `M${i + 0.5} ${(20 - height).toFixed(1)}V${(20 + height).toFixed(1)}`;
  });
  return (
    <svg aria-hidden="true" className="w-full h-full text-teal-300/80" viewBox={`0 0 ${count} 40`} preserveAspectRatio="none">
      <path d={path} stroke="currentColor" strokeWidth="0.72" />
    </svg>
  );
});
