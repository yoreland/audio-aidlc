import "dotenv/config";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { handleConnection } from "./ws-handler.js";

const PORT = parseInt(process.env.PORT || "3001", 10);

/**
 * Validate AWS credentials are available before starting the server.
 * Surfaces a clear error message if credentials cannot be resolved.
 */
async function validateCredentials(): Promise<boolean> {
  try {
    const provider = fromNodeProviderChain();
    await provider();
    console.log("[Server] AWS credentials validated successfully");
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[Server] AWS credential validation failed:", message);
    console.error(
      "[Server] Please configure AWS credentials via environment variables " +
        "(AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY) or AWS credential chain " +
        "(~/.aws/credentials, IAM role, etc.)"
    );
    return false;
  }
}

const server = createServer((_req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ status: "ok", service: "audio-aidlc-server" }));
});

const wss = new WebSocketServer({ server });

wss.on("connection", (ws) => {
  console.log("[WS] Client connected");
  handleConnection(ws);
});

// Validate credentials then start the server
validateCredentials().then((valid) => {
  if (!valid) {
    console.warn(
      "[Server] Starting without valid AWS credentials. " +
        "Sessions will fail until credentials are configured."
    );
  }
  server.listen(PORT, () => {
    console.log(`[Server] Listening on port ${PORT}`);
    console.log(`[Server] WebSocket endpoint: ws://localhost:${PORT}`);
  });
});

export { server, wss };
