import { useCallback, useEffect, useState } from "react";
import axios from "axios";

// Returns the name of the player ("ffplay" / "ffmpeg") that host audio needs
// for `deviceId` but this host doesn't have, or null when it is there, host
// audio is off, or the check couldn't run. `recheck` re-queries (after the
// operator installs ffmpeg, say). Mirrors util/audioPlayers.playerFor, kept
// inline so this client module doesn't pull in fs.
export default function useHostAudioPlayerMissing(enabled, deviceId) {
  const [players, setPlayers] = useState(null);

  const recheck = useCallback(async () => {
    try {
      const { data } = await axios.get("/api/system/audio_players");
      setPlayers(data?.cloud ? null : data);
    } catch {
      setPlayers(null);
    }
  }, []);

  useEffect(() => {
    if (enabled) recheck();
  }, [enabled, recheck]);

  if (!enabled || !players) return { missing: null, recheck };
  const needed = deviceId && deviceId !== "default" ? "ffmpeg" : "ffplay";
  return { missing: players[needed] ? null : needed, isDesktop: !!players.isDesktop, recheck };
}

// Operator-facing explanation for a missing player.
export function missingPlayerText(name, isDesktop) {
  const how = isDesktop
    ? "Install ffmpeg on this computer (it includes ffplay; on a Mac: brew install ffmpeg), then restart Backyard Hero."
    : "Install the ffmpeg package on this device.";
  return `Show audio won't play on this device: ${name} isn't installed. ${how}`;
}
