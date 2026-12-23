import React, { useMemo, useState } from "react";
import { FiDownload, FiExternalLink, FiTarget } from "react-icons/fi";
import { Button, SegmentedControl, selectClass } from "@/design";
import { Preview, usePreviewClock } from "@/components/simulation/Simulation";
import { getSegments } from "@/util/segments";
import {
  exportSectionEffect, firePeriod, isBreak, savedEffect, sectionBounds, shellEntries,
} from "@/util/simulation/effects";
import { itemScene } from "@/util/simulation/itemScene";
import { previewOffset } from "@/util/simulation/scene";
import { videoReference } from "@/util/simulation/video";

function targetName(row, target) {
  let name = row?.type === "AERIAL_SHELL" ? "Pack default" : "Whole item";
  if (target.shell_number != null) name = "Shell #" + target.shell_number;
  if (target.segment_id != null) {
    const sections = row?.sections ?? getSegments(row);
    const index = sections.findIndex(s => s.id === target.segment_id);
    name = index < 0 ? "Section " + target.segment_id :
      "Section " + (index + 1) + (sections[index].name ? " · " + sections[index].name : "");
  }
  return target.block_index == null ? name : name + " · Block " + (target.block_index + 1);
}

// Use the same item renderer and section clock as Inventory. Never substitute
// a generated default when the selected shell or section has no saved visual.
function previewFor(row, target) {
  if (!row) return null;
  const item = row.metadata ? row : { ...row, metadata: {
    simulation3d: row.simulation3d, segments: row.sections, pack_shell_data: { shells: row.shells },
  } };
  const sections = getSegments(item);
  const section = sections.find(s => s.id === target.segment_id);
  const shell = shellEntries(item).find(s => String(s.number) === String(target.shell_number));
  if ((target.segment_id != null && !section) || (target.shell_number != null && !shell)) return null;
  const visual = savedEffect(item, section || shell);
  if (!visual) return null;
  const scene = itemScene(item, shell, section);
  if (!scene.events.length) return null;
  const effect = section ? exportSectionEffect(item, section) : visual;
  const timeline = section && savedEffect(item)?.timeline;
  const bounds = timeline && sectionBounds(timeline, sections, section);
  const sectionStart = bounds ? timeline[bounds.start].at : 0;
  const block = effect.timeline?.[target.block_index ?? 0];
  const first = scene.events[0];
  const still = block
    ? block.at + (isBreak(block.style) ? block.liftDelay : 0) + previewOffset(block, firePeriod(block))
    : first.time + previewOffset(first);
  const colors = [...new Set(scene.events.flatMap(event => event.colors))].slice(0, 8);
  return { scene, effect, colors, sectionStart, still, block, video: videoReference(item) };
}

function download(effect, label) {
  const link = document.createElement("a");
  const url = URL.createObjectURL(new Blob([JSON.stringify(effect, null, 2)], { type: "application/json" }));
  link.href = url;
  link.download = label.replace(/[^a-z0-9_-]+/gi, "-").slice(0, 120) + ".byh.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Player({ before, after, target, label }) {
  const proposed = useMemo(() => previewFor(after, target), [after, target]);
  const saved = useMemo(() => previewFor(before, target), [before, target]);
  const changed = useMemo(() => saved && JSON.stringify(saved.effect) !== JSON.stringify(proposed?.effect),
    [saved, proposed]);
  const [version, setVersion] = useState("proposed");
  const [time, setTime] = useState(null);
  const [playing, setPlaying] = useState(false);
  const view = version === "saved" ? saved : proposed;
  const duration = view?.scene.duration ?? 0;
  const cursor = Math.min(time ?? view?.still ?? 0, duration);
  usePreviewClock(playing, cursor, duration, setTime, setPlaying);
  if (!view) return <p className="text-sm text-fg-muted">No 3D preview for this selection.</p>;
  const { scene, colors, video, sectionStart, block, effect } = view;
  const videoTime = video && Math.max(0, Math.floor(video.start + video.offset + sectionStart + cursor));
  const focus = target.block_index != null && block;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {changed ? <SegmentedControl label="Compare visuals" value={version} options={[
          { value: "proposed", label: "Proposed" }, { value: "saved", label: "Saved" },
        ]} onChange={next => { setPlaying(false); setVersion(next); }} /> :
          <span className="text-sm font-semibold text-fg-primary">{saved ? "Saved" : "Proposed"} 3D preview</span>}
        <div className="flex flex-wrap items-center gap-1">
          {focus && <Button type="button" variant="subtle" size="xs" leading={<FiTarget />}
            onClick={() => { setPlaying(false); setTime(null); }}>Jump to edit</Button>}
          {video && <Button as="a" variant="ghost" size="xs" trailing={<FiExternalLink />}
            href={`https://www.youtube.com/watch?v=${video.videoId}&t=${videoTime}s`} target="_blank" rel="noopener noreferrer"
            title="Open the reference video at the preview time">Reference video</Button>}
          <Button type="button" variant="outline" size="xs" leading={<FiDownload />}
            onClick={() => download(effect, [after.name, label, changed ? version : saved ? "saved" : "proposed"].join("-"))}>
            Export JSON
          </Button>
        </div>
      </div>
      <Preview scene={scene} single height="clamp(220px, 34vh, 340px)" duration={duration}
        time={cursor} playing={playing} onSeek={setTime} onPlay={next => {
          if (next && (time == null || cursor >= duration)) setTime(focus ? block.at : 0);
          setPlaying(next);
        }} />
      <div className="flex items-center gap-2 text-xs text-fg-secondary">
        <span className="flex -space-x-0.5">
          {colors.map(color => <span key={color} title={color} className="size-3 rounded-full border border-surface-1"
            style={{ backgroundColor: color }} />)}
        </span>
        <span className="truncate capitalize">{(block || scene.events[0]).style}</span>
        <span className="ml-auto whitespace-nowrap tabular-nums">
          {scene.events.length} {scene.events.length === 1 ? "effect" : "effects"} · {duration.toFixed(2)} s
        </span>
      </div>
    </>
  );
}

const wholeItem = [{}];

export default function McpVisualReview({ before, after, targets }) {
  const [index, setIndex] = useState(0);
  if (!after) return null;
  const choices = targets?.length ? targets : wholeItem;
  const selected = choices[index] ? index : 0;
  const target = choices[selected];
  const label = targetName(after, target);
  return (
    <section aria-label="3D visual review" className="min-w-0 space-y-2.5">
      {choices.length > 1 ? (
        <select aria-label="Preview target" value={selected} onChange={e => setIndex(Number(e.target.value))}
          className={selectClass}>
          {choices.map((choice, i) => <option key={i} value={i}>{targetName(after, choice)}</option>)}
        </select>
      ) : <p className="truncate text-xs font-medium text-fg-secondary">{label}</p>}
      <Player key={JSON.stringify([after.id, after.revision, target])}
        before={before} after={after} target={target} label={label} />
    </section>
  );
}
