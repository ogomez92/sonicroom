import { createServer, type Server } from "node:http";

// What a restart would interrupt right now — read by deploy.sh before it
// restarts the service. Counts only: no room names, no people.
export interface LiveStatus {
  idle: boolean;
  rooms: number;
  participants: number;
  recording: number;
  streaming: number;
}

export interface LiveRoom {
  participants: number;
  recording: boolean;
  streaming: boolean;
}

export function liveStatus(rooms: LiveRoom[]): LiveStatus {
  const live = rooms.filter((r) => r.participants > 0 || r.recording || r.streaming);
  const status = {
    rooms: live.length,
    participants: live.reduce((n, r) => n + r.participants, 0),
    recording: live.filter((r) => r.recording).length,
    streaming: live.filter((r) => r.streaming).length,
  };
  return { idle: status.rooms === 0, ...status };
}

export const DEFAULT_STATUS_PORT = 3101;

// Served on 127.0.0.1 only, on its own port, so the reverse proxy never
// forwards to it and nothing off the box can ask. A port that can't be bound
// is logged, never fatal — the app itself doesn't depend on it.
export function startStatusServer(
  rooms: () => LiveRoom[],
  port = Number(process.env.STATUS_PORT) || DEFAULT_STATUS_PORT,
): Server {
  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/status") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(liveStatus(rooms())));
  });
  server.on("error", (err) => console.warn(`[status] not available on 127.0.0.1:${port}: ${err}`));
  server.listen(port, "127.0.0.1", () => console.log(`[status] 127.0.0.1:${port}/status`));
  return server;
}
