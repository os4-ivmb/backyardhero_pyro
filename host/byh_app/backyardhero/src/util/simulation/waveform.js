// Both audio sources use the original video clock. Store a peak every
// 10 ms instead of retaining a decoded AudioBuffer in the editor.
export function audioPeaks(buffer) {
  const rate = 100;
  const peaks = new Uint8Array(Math.ceil(buffer.length * rate / buffer.sampleRate));
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const samples = buffer.getChannelData(channel);
    let from = 0;
    for (let i = 0; i < peaks.length; i++) {
      const to = Math.min(samples.length, Math.ceil((i + 1) * buffer.sampleRate / rate));
      let peak = 0;
      while (from < to) peak = Math.max(peak, Math.abs(samples[from++]));
      peaks[i] = Math.max(peaks[i], Math.min(255, Math.round(peak * 255)));
    }
  }
  return { rate, duration: buffer.duration, peaks };
}

// Project onto the whole-item ruler, including when the player is showing
// a section. Keep gaps outside the recording distinct from actual silence.
export function waveformColumns({ peaks, rate, duration }, zero, span, count) {
  const bars = new Array(count).fill(null);
  if (!(span > 0)) return bars;
  for (let i = 0; i < count; i++) {
    const start = zero + span * i / count;
    const end = zero + span * (i + 1) / count;
    if (end <= 0 || start >= duration) continue;
    const from = Math.max(0, Math.floor(start * rate + 1e-8));
    const to = Math.min(peaks.length, Math.ceil(end * rate - 1e-8));
    let peak = 0;
    for (let k = from; k < to; k++) peak = Math.max(peak, peaks[k]);
    bars[i] = peak;
  }
  return bars;
}
