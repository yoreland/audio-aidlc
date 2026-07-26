import "dotenv/config";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { handleConnection } from "./ws-handler.js";

const PORT = parseInt(process.env.PORT || "3001", 10);

const server = createServer((_req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ status: "ok", service: "audio-aidlc-server" }));
});

const wss = new WebSocketServer({ server });

wss.on("connection", (ws) => {
  console.log("[WS] Client connected");
  handleConnection(ws);
});

server.listen(PORT, () => {
  console.log(`[Server] Listening on port ${PORT}`);
  console.log(`[Server] WebSocket endpoint: ws://localhost:${PORT}`);
});

export { server, wss };
