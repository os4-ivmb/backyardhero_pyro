import { execFile } from 'child_process';
import { promisify } from 'util';
import { caps } from '@/util/profile';
import { findProfileScript, findPython } from '@/util/profileScripts';

const run = promisify(execFile);
// Store only peaks, keyed by the video itself so offsets never require a
// second analysis. Bound memory and allow one decoder at a time per host.
const cache = new Map();
let running;

async function analyze(videoId, script) {
  const { stdout } = await run(findPython(script), [script, videoId], {
    timeout: 120000, maxBuffer: 2 * 1024 * 1024,
  });
  const result = JSON.parse(stdout.trim().split('\n').pop());
  if (result.error) return result;
  if (result.rate !== 100 || !Array.isArray(result.peaks) || !result.peaks.length ||
      result.peaks.length > 360000 || !(result.duration > 0)) throw new Error('Invalid audio data');
  if (cache.size >= 6) cache.delete(cache.keys().next().value);
  cache.set(videoId, result);
  return result;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).end();
  }
  if (caps.profile !== 'local') {
    return res.status(501).json({ error: 'Choose a matching audio file in the cloud editor.' });
  }
  // Only accept a video ID, including for an item still being drafted.
  // The analysis tool constructs the YouTube URL itself.
  const videoId = req.body?.videoId;
  if (typeof videoId !== 'string' || !/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return res.status(400).json({ error: 'Choose a valid YouTube video.' });
  }
  if (cache.has(videoId)) return res.status(200).json(cache.get(videoId));
  if (running && running.videoId !== videoId) {
    return res.status(429).json({ error: 'Another waveform is loading. Try again in a moment.' });
  }
  const script = findProfileScript('video_waveform.py');
  if (!script) return res.status(503).json({ error: 'YouTube audio analysis is unavailable on this host.' });
  try {
    running ??= { videoId, result: analyze(videoId, script).finally(() => { running = null; }) };
    const result = await running.result;
    return res.status(result.error ? 422 : 200).json(result);
  } catch (error) {
    return res.status(502).json({ error: error.killed ? 'Audio analysis timed out.' : 'Unable to read YouTube audio on this host.' });
  }
}
