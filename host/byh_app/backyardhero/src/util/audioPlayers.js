import fs from 'fs';
import path from 'path';

// Which of the host-audio players can run here. The `audio_player` service
// and /api/system/audio_test play the show audio through ffplay (system
// default output) or ffmpeg (a specific ALSA device). Neither is bundled
// with the desktop app (T24), so a desktop host may have neither; the
// Settings card and the console warn instead of the show running silently.
//
// Looks the names up on PATH the same way the service's shutil.which() does.
// The Next server and the Python services get the same environment from the
// supervisor, so the answer here matches what the service sees.

function isExecutable(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findOnPath(name, env = process.env) {
  const dirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

export function playerStatus(env = process.env) {
  return {
    ffplay: !!findOnPath('ffplay', env),
    ffmpeg: !!findOnPath('ffmpeg', env),
  };
}

// The player a given output device needs (mirrors audio_player._spawn_args).
export function playerFor(deviceId) {
  return deviceId && deviceId !== 'default' ? 'ffmpeg' : 'ffplay';
}
