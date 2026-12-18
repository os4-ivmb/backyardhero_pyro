import React, { useEffect, useMemo, useRef, useState } from "react";
import { FiTarget, FiVideo, FiVideoOff } from "react-icons/fi";
import { Button, cn, inputClass } from "@/design";
import { createVideoSync, videoInRange, withVideoOffset } from "@/util/simulation/video";
import { WaveformControls } from "./VideoWaveform";
import { usePreviewClock } from "./Simulation";

// Shared loader from the original shot timing editor. Load only on request
// and allow another attempt if the script was blocked or the host was offline.
let ytApiPromise;
function loadYouTubeIframeApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (ytApiPromise) return ytApiPromise;
  ytApiPromise = new Promise((resolve, reject) => {
    const previous = window.onYouTubeIframeAPIReady;
    const script = document.createElement("script");
    const timeout = setTimeout(fail, 12000);
    function fail() {
      clearTimeout(timeout);
      script.remove();
      window.onYouTubeIframeAPIReady = previous;
      ytApiPromise = null;
      reject(new Error("YouTube unavailable"));
    }
    window.onYouTubeIframeAPIReady = () => {
      clearTimeout(timeout);
      window.onYouTubeIframeAPIReady = previous;
      resolve(window.YT);
      previous?.();
    };
    script.src = "https://www.youtube.com/iframe_api";
    script.async = true;
    script.onerror = fail;
    document.head.appendChild(script);
  });
  return ytApiPromise;
}

function useYouTubePlayer(videoId, position) {
  const host = useRef(null);
  const start = useRef(position);
  const [ready, setReady] = useState(null);
  const [length, setLength] = useState(0);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => { start.current = position; }, [position]);
  useEffect(() => {
    const wrapper = host.current;
    if (!videoId || !wrapper) return;
    let disposed = false;
    let instance;
    setFailed(false);
    const fail = () => {
      if (disposed) return;
      clearTimeout(timeout);
      setFailed(true);
      setReady(null);
      instance?.destroy();
      instance = null;
    };
    const timeout = setTimeout(fail, 20000);
    loadYouTubeIframeApi().then(YT => {
      if (disposed) return;
      // YouTube replaces this element with an iframe. React owns the wrapper.
      const node = document.createElement("div");
      wrapper.appendChild(node);
      instance = new YT.Player(node, {
        videoId, width: "100%", height: "100%",
        playerVars: {
          origin: window.location.origin, start: Math.max(0, Math.floor(start.current)),
          rel: 0, playsinline: 1,
        },
        events: {
          onReady: e => {
            if (disposed || !instance) return;
            clearTimeout(timeout);
            setLength(e.target.getDuration());
            setReady({ videoId, player: e.target });
          },
          onStateChange: e => {
            if (!disposed && instance) setLength(e.target.getDuration());
          },
          onError: fail,
        },
      });
    }).catch(fail);
    return () => {
      disposed = true;
      clearTimeout(timeout);
      instance?.destroy();
      wrapper.replaceChildren();
      setReady(null);
    };
  }, [videoId, attempt]);
  const player = ready?.videoId === videoId ? ready?.player : null;
  return { host, player, length, failed, retry: () => setAttempt(n => n + 1) };
}

function Offset({ video, onChange }) {
  const [draft, setDraft] = useState(null);
  const nudge = delta => onChange(Number((video.offset + delta).toFixed(3)));
  return (
    <div className="flex items-center gap-1 text-xs text-fg-secondary">
      <span className="mr-1">Video offset (s)</span>
      <Button type="button" size="xs" aria-label="Decrease video offset by 0.05 seconds"
        onClick={() => nudge(-0.05)}>−</Button>
      <input aria-label="Video offset (s)" className={cn(inputClass, "max-w-24")} type="number" step="any"
        value={draft ?? video.offset}
        onChange={e => {
          setDraft(e.target.value);
          if (Number.isFinite(e.target.valueAsNumber)) onChange(e.target.valueAsNumber);
        }}
        onBlur={() => setDraft(null)} />
      <Button type="button" size="xs" aria-label="Increase video offset by 0.05 seconds"
        onClick={() => nudge(0.05)}>+</Button>
    </div>
  );
}

export default function VideoComparison({
  item, video, waveform, onWaveform, onMetadataChange, sectionStart, onZero, time, playing, duration, setTime, setPlaying, children,
}) {
  const [visible, setVisible] = useState(false);
  const shown = visible && !!video;
  const start = video ? video.start + video.offset : 0;
  const origin = start + sectionStart;
  const { host, player, length, failed, retry } = useYouTubePlayer(shown ? video.videoId : null, origin + time);
  const clock = useMemo(() => player && createVideoSync(player), [player]);
  const linked = clock && videoInRange(time, origin, length);
  usePreviewClock(playing && !linked, time, duration, setTime, setPlaying);
  useEffect(() => {
    clock?.sync({ time, playing, origin, duration, length }, performance.now());
  }, [clock, time, playing, origin, duration, length]);
  useEffect(() => {
    if (!clock) return;
    const timer = setInterval(() => {
      const frame = clock.read(performance.now());
      if (!frame) return;
      setTime(frame.time);
      setPlaying(frame.playing);
    }, 50);
    return () => clearInterval(timer);
  }, [clock, setTime, setPlaying]);

  const offset = value => onMetadataChange(withVideoOffset(item, value));
  const setZero = () => {
    const value = clock.zeroAtCursor(video.start, performance.now());
    if (value == null) return;
    onZero();
    offset(value);
  };
  return (
    <>
      {video && <div className="flex flex-wrap items-center gap-2 pb-2">
        <Button type="button" size="sm" variant="outline" aria-expanded={shown}
          leading={shown ? <FiVideoOff /> : <FiVideo />} onClick={() => setVisible(!visible)}>
          {shown ? "Hide video" : "Show video"}
        </Button>
        <WaveformControls key={"audio-" + video.videoId} videoId={video.videoId} waveform={waveform} onChange={onWaveform} />
        {(shown || waveform?.visible) && <>
          {shown && <Button type="button" size="sm" variant="subtle" leading={<FiTarget />} disabled={!player}
            title="Set the whole item’s 3D timeline to 0:00 at the current YouTube frame"
            onClick={setZero}>Set 3D zero here</Button>}
          <Offset key={video.videoId} video={video} onChange={offset} />
          <Button type="button" size="xs" variant="ghost" disabled={!video.offset}
            onClick={() => offset(0)}>Reset offset</Button>
          <span className="text-xs text-fg-secondary tabular-nums ml-auto">
            {start < 0 ? "3D zero is " + Number((-start).toFixed(3)) + "s before video" :
              "3D 0:00 = YouTube " + Number(start.toFixed(3)) + "s"}
          </span>
        </>}
      </div>}
      <div className={cn("grid grid-cols-1 gap-3", shown && "md:grid-cols-2")}>
        {children}
        {shown && <div className="relative h-[280px] overflow-hidden rounded-md border border-border-subtle bg-black">
          <div ref={host} className="size-full [&>iframe]:size-full" />
          {!player && <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-sm text-white/80" role="status">
            {failed ? <>
              <span>Couldn’t load the YouTube video.</span>
              <Button type="button" size="sm" variant="outline" onClick={retry}>Try again</Button>
            </> : "Loading YouTube…"}
          </div>}
        </div>}
      </div>
    </>
  );
}
