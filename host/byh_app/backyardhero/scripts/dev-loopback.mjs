// Docker Desktop can give localhost and LAN clients the same source address.
// The dev compose files publish this port ONLY on the host's 127.0.0.1.
// Keep the ordinary LAN port separate. Forward the original Host/Origin and
// WebSocket traffic so review URLs and the dev UI also work on the local port.
import { createServer, connect } from "node:net";

if (process.env.BYH_DEV_LOOPBACK !== "1") process.exit(0);
createServer((client) => {
  const app = connect(1776, "127.0.0.1");
  client.on("error", () => app.destroy());
  app.on("error", () => client.destroy());
  client.on("close", () => app.destroy());
  app.on("close", () => client.destroy());
  client.pipe(app).pipe(client);
}).listen(1777, "0.0.0.0");
