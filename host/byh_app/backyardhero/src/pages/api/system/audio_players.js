import { caps } from '@/util/profile';
import { getHostInfo } from '@/util/host';
import { playerStatus } from '@/util/audioPlayers';

// GET /api/system/audio_players
//   → { ffplay: bool, ffmpeg: bool, isDesktop: bool }
//   Whether this host can play show audio at all (see util/audioPlayers.js).
//   Cheap (a PATH scan), so the console can call it when a show loads.
export default function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET']);
    return res.status(405).end(`Method ${req.method} Not Allowed`);
  }
  if (caps.profile === 'cloud') {
    return res.status(200).json({ ffplay: false, ffmpeg: false, isDesktop: false, cloud: true });
  }
  return res.status(200).json({ ...playerStatus(), isDesktop: !!getHostInfo().is_desktop });
}
