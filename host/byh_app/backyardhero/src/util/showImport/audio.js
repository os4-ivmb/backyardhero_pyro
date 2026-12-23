import { apiUrl } from "@/util/clientEnv";
import { audioFieldFromShow, DEFAULT_TRACK_BPM, newTrackId } from "@/utils/audioTracks";

// Length in seconds, or null when the browser cannot read the file.
export function readAudioDuration(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    const done = (seconds) => {
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(seconds) ? seconds : null);
    };
    audio.preload = "metadata";
    audio.onloadedmetadata = () => done(audio.duration);
    audio.onerror = () => done(null);
    audio.src = url;
  });
}

// Upload a song and return the show's `audioFile` value.
export async function uploadShowAudio(file, durationSec) {
  const form = new FormData();
  form.append("audio", file);
  const response = await fetch(apiUrl("/api/shows/upload-audio"), { method: "POST", body: form });
  if (!response.ok) throw new Error("The audio file could not be uploaded.");
  const { url } = await response.json();
  const track = {
    ...DEFAULT_TRACK_BPM,
    id: newTrackId(), url, name: file.name, size: file.size, type: file.type,
    lastModified: file.lastModified, durationSec,
  };
  return audioFieldFromShow({ tracks: [track], audioOffsetMs: 0 });
}
