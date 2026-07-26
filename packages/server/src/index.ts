import "dotenv/config";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { existsSync, statSync, createReadStream } from "node:fs";
import { join, extname, resolve } from "node:path";
import { WebSocketServer } from "ws";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { handleConnection } from "./ws-handler.js";

const PORT = parseInt(process.env.PORT || "3001", 10);

/**
 * Directory containing the built static web assets.
 * In the Docker container this is /app/packages/web/dist/.
 * In development this defaults to ../web/dist relative to server dist.
 */
const STATIC_DIR = resolve(
  process.env.STATIC_DIR || join(import.meta.dirname, "../../web/dist")
);

/** Simple MIME type map for common static file extensions. */
const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".webm": "audio/webm",
  ".ogg": "audio/ogg",
  ".webp": "image/webp",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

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

/** Serve a static file or fall back to index.html for SPA routing. */
function handleHttpRequest(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url || "/", `http://localhost:${PORT}`);
  const pathname = url.pathname;

  // Health check endpoint
  if (pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", service: "audio-aidlc-server" }));
    return;
  }

  // Attempt to serve a static file
  const safePath = pathname.replace(/\.\./g, "");
  let filePath = resolve(STATIC_DIR, safePath.startsWith("/") ? safePath.slice(1) : safePath);

  // Verify resolved path stays within STATIC_DIR (path traversal protection)
  if (!filePath.startsWith(STATIC_DIR + "/") && filePath !== STATIC_DIR) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("Forbidden");
    return;
  }

  // If path is a directory, look for index.html inside it
  if (existsSync(filePath) && statSync(filePath).isDirectory()) {
    filePath = join(filePath, "index.html");
  }

  if (existsSync(filePath) && statSync(filePath).isFile()) {
    const ext = extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": contentType });
    createReadStream(filePath).pipe(res);
    return;
  }

  // SPA fallback: serve index.html for any path that doesn't match a real file
  const indexPath = join(STATIC_DIR, "index.html");
  if (existsSync(indexPath)) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    createReadStream(indexPath).pipe(res);
    return;
  }

  // If no static dir is available, return basic JSON response
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ status: "ok", service: "audio-aidlc-server" }));
}

const server = createServer(handleHttpRequest);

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
    console.log(`[Server] Static files: ${STATIC_DIR}`);
  });
});

export { server, wss };
