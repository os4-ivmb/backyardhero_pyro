import fs from "node:fs";
import { STATE_FILE_PATH } from "@/util/paths";

// From the daemon's last snapshot. No snapshot means no daemon, and so no
// show on the receivers.
export function showIsLoaded() {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_FILE_PATH, "utf8"));
    const fw = state.fw_state ?? state;
    return Boolean(fw.loaded_show_id || fw.show_loaded || fw.show_running || String(fw.proto_handler_status ?? "").startsWith("START"));
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw new Error("BYH can't tell whether a show is loaded. Try again in a moment.");
  }
}
