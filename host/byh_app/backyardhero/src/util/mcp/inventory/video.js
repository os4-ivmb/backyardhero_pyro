import { z } from "zod";

export const YOUTUBE_FALLBACK = "If you cannot download a YouTube video or analyze it locally, play it in a browser and evaluate the footage there.";

// Agents inspect the footage. BYH never fetches arbitrary URLs or reads paths
// supplied by the caller. Only a canonical YouTube link can reach inventory.
export const productVideo = z.strictObject({
  youtube_id: z.string().regex(/^[\w-]{11}$/).optional()
    .describe("11-character YouTube ID of the exact demo you watched. Saved only for new items."),
  start_s: z.int().min(0).max(86400).optional()
    .describe("Whole seconds into the video where the piece starts, excluding title cards."),
  source: z.string().trim().min(1).max(512).optional()
    .describe("Short video title or source label for review, required without a YouTube ID. Omit private paths."),
}).refine(v => v.youtube_id || v.source, "Identify the product video by youtube_id or source.");

export function newVideoFields(video) {
  return video?.youtube_id
    ? { youtube_link: "https://youtu.be/" + video.youtube_id, youtube_link_start_sec: video.start_s ?? 0 }
    : { youtube_link: null, youtube_link_start_sec: null };
}
