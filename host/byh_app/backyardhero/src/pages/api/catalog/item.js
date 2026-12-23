import { forwardToLibrary } from "@/util/libraryProxy";
import { libraryId } from "@/util/pyroLibrary";

export const config = { api: { bodyParser: { sizeLimit: "640kb" } } };

export default (req, res) => forwardToLibrary(req, res, { path: "/api/pyro", name: "Pyro Library", validId: libraryId });
