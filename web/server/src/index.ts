// MUST stay first: populates process.env from the repo-root .env before any
// other module is evaluated (several read process.env as they load).
import "./load-env.js";
import express from "express";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createWorker } from "mediasoup";
import type { Worker } from "mediasoup/types";
import {
  workerSettings,
  resolveWorkerCount,
  transportOptions,
  announcedAddresses,
} from "./mediasoup-config.js";
import { setWorkers, getPublicRooms, getRoomInfo, getRooms } from "./room-manager.js";
import { roomNameSchema } from "./signaling/schemas.js";
import { createSignalingServer } from "./signaling.js";
import { ReservationStore, reservationsFilePath } from "./reservations.js";
import { createAdminRouter } from "./admin.js";
import { startStatusServer } from "./status.js";
import { RecordingManager } from "./recording.js";
import { createRecordingRouter } from "./recording-routes.js";
import { resolveRetention } from "./recording-archive.js";
import { StreamManager } from "./streaming.js";
import {
  assertPublicAudioUrl,
  classifyLibraryEntries,
  fetchPublicAudio,
  isAudioContentType,
  isAudioFileName,
  looksLikeStreamContentType,
  resolveLibraryPath,
  streamFallbackAudio,
  TranscodeBusyError,
} from "./audio-sources.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = parseInt(process.env.PORT || "3100", 10);
const AUDIO_LIBRARY_DIR = process.env.AUDIO_LIBRARY_DIR || "/var/lib/sonicroom/media";

// Display name of this instance, shown as the app title (lobby heading + browser
// tab). Operators rebrand a deployment by setting INSTANCE_NAME in .env; it's
// injected into the served index.html at runtime (see below), so a pre-built
// client is rebranded without a rebuild. Defaults to "SonicRoom".
const INSTANCE_NAME = process.env.INSTANCE_NAME?.trim() || "SonicRoom";

// Where this instance's clients mint ephemeral TURN credentials (our coturn runs
// with `use-auth-secret`, so the long-lived secret never leaves the relay host).
// Injected into the served index.html alongside INSTANCE_NAME, so an operator
// points a deployment at their own minter with no client rebuild. Unset keeps
// the client's built-in default (see client/src/lib/runtime-config.ts).
const TURN_CREDENTIAL_URL = process.env.TURN_CREDENTIAL_URL?.trim() || "";

async function main() {
  // Create mediasoup workers — one per core unless MEDIASOUP_WORKERS pins the
  // count (resolved here, not at module load, so it sees the .env above).
  const { count: workerCount, warning: workerWarning } = resolveWorkerCount();
  if (workerWarning) console.warn(workerWarning);
  const workers: Worker[] = [];
  for (let i = 0; i < workerCount; i++) {
    const worker = await createWorker(workerSettings);
    worker.on("died", () => {
      console.error(`Worker ${worker.pid} died, exiting...`);
      process.exit(1);
    });
    workers.push(worker);
  }
  setWorkers(workers);
  console.log(`Created ${workers.length} mediasoup worker(s)`);

  const app = express();
  app.use(express.json({ limit: "64kb" }));
  const httpServer = createServer(app);

  const recordingManager = new RecordingManager();
  // Recordings survive restarts: pick up what an earlier run left on disk
  // (closing off any a crash cut short) and start the retention sweep.
  const retentionWarning = resolveRetention().warning;
  if (retentionWarning) console.warn(retentionWarning);
  await recordingManager.loadArchive();
  const streamManager = new StreamManager();
  // Host-keyed room reservations (reservations.ts): a JSON file written by
  // `pnpm reserve`, re-read on change; the server never writes it.
  const reservations = new ReservationStore(reservationsFilePath());
  createSignalingServer(httpServer, recordingManager, streamManager, reservations);
  // Health check
  app.get("/health", (_req, res) => {
    res.json({ status: "ok", workers: workers.length });
  });

  // Public room directory for the lobby: the live, publicly-listed rooms and who
  // is currently in each. Private rooms are never included. Polled by the lobby
  // (the visitor isn't connected to a socket yet), so it's a plain GET.
  app.get("/api/public-rooms", (_req, res) => {
    res.json({ rooms: getPublicRooms() });
  });

  // Look up ONE room by name, public or private: 200 + occupancy if it's live,
  // 404 if it isn't. A room only exists while it holds at least one peer, so a
  // 404 means "nobody is in a room by that name" — it is NOT proof the name is
  // unused, and a 200 is not an invitation (joining still goes through the
  // knock gate / IP bans in signaling). Unauthenticated like the rest of /api,
  // and it answers for private rooms too, so it does leak "is anyone in <name>
  // right now" to anyone who can guess the name; only the count is exposed,
  // never the participants. Gate it if that matters for your deployment.
  app.get("/api/rooms/:name", (req, res) => {
    const parsed = roomNameSchema.safeParse(req.params.name);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid room name" });
      return;
    }
    const info = getRoomInfo(parsed.data);
    // `reserved`: the name is held by a host (reservations.ts). On a 404 it
    // tells an early visitor "wait for the host" apart from "nobody's here".
    const reserved = reservations.has(parsed.data);
    if (!info) {
      res.status(404).json({ exists: false, name: parsed.data, reserved, error: "Room not found" });
      return;
    }
    res.json({ exists: true, reserved, ...info });
  });

  // Audio sources for the in-call music/file streamer. The library is a
  // browsable tree of folders + audio files under AUDIO_LIBRARY_DIR; URL
  // playback goes through the same-origin proxy below so Web Audio can consume
  // sources whose origin does not provide CORS headers. `?path=` is a relative
  // subfolder, validated by resolveLibraryPath (no traversal out of the root).
  app.get("/api/audio-library", async (req, res) => {
    const rel = typeof req.query.path === "string" ? req.query.path : "";
    const resolved = resolveLibraryPath(AUDIO_LIBRARY_DIR, rel);
    if (!resolved) {
      res.status(400).json({ error: "Invalid library path" });
      return;
    }
    try {
      const dirents = await readdir(resolved.abs, { withFileTypes: true });
      const entries = classifyLibraryEntries(
        dirents.map((d) => ({ name: d.name, isDirectory: d.isDirectory(), isFile: d.isFile() })),
      );
      res.json({ path: resolved.rel, entries });
    } catch (err) {
      // An absent/unconfigured library dir is the common case (the default
      // /var/lib/sonicroom/media may not exist) — report it as empty rather
      // than an error so the picker just shows "no server files".
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        res.json({ path: resolved.rel, entries: [] });
        return;
      }
      console.error(`[audio-library] list failed: ${String(err)}`);
      res.status(500).json({ error: "Could not list server audio files" });
    }
  });

  // Serve one library file. `?path=` is the relative path (may include
  // subfolders), validated the same way and required to name an audio file.
  app.get("/api/audio-library/file", (req, res) => {
    const rel = typeof req.query.path === "string" ? req.query.path : "";
    const resolved = resolveLibraryPath(AUDIO_LIBRARY_DIR, rel);
    if (!resolved || resolved.rel === "" || !isAudioFileName(path.basename(resolved.rel))) {
      res.status(404).json({ error: "Audio file not found" });
      return;
    }
    res.sendFile(resolved.rel, { root: AUDIO_LIBRARY_DIR, dotfiles: "deny" }, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: "Audio file not found" });
    });
  });

  app.get("/api/audio-proxy", async (req, res) => {
    const raw = typeof req.query.url === "string" ? req.query.url : "";
    if (!raw) {
      res.status(400).json({ error: "Missing audio URL" });
      return;
    }

    // Validate up front: blocks private/SSRF targets for both the direct proxy
    // and the yt-dlp fallback, and gives a clean 400 for an unusable URL.
    try {
      await assertPublicAudioUrl(raw);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Audio URL failed" });
      return;
    }

    // Whether the failed direct fetch looked like a media stream (IPTV/HLS/DASH/
    // octet-stream) rather than a web page — routes the fallback to ffmpeg first.
    let preferFfmpeg = false;

    // 1) Direct path: a plain audio file or Icecast/HTTP radio stream. Kept for
    //    these because it preserves Range requests (seeking) with no transcode.
    try {
      const upstream = await fetchPublicAudio(raw, req.headers.range);
      const status = upstream.statusCode ?? 502;
      const contentType = upstream.headers["content-type"] || "";
      if (status >= 200 && status < 300 && isAudioContentType(contentType)) {
        res.status(status);
        res.setHeader("Content-Type", contentType);
        for (const header of [
          "accept-ranges",
          "content-length",
          "content-range",
          "icy-br",
          "icy-name",
        ]) {
          const value = upstream.headers[header];
          if (value) res.setHeader(header, value);
        }
        res.on("close", () => upstream.destroy());
        upstream.on("error", (err) => {
          console.error(`[audio-proxy] stream failed: ${String(err)}`);
          res.destroy(err);
        });
        upstream.pipe(res);
        return;
      }
      // Not directly playable (an HTML page, a player redirect, a hotlink block,
      // an IPTV `.ts`/octet-stream, …) — fall through to the transcoder. Note
      // whether it smelled like a media stream so the fallback prefers ffmpeg.
      preferFfmpeg = looksLikeStreamContentType(contentType);
      upstream.destroy();
    } catch (err) {
      console.error(`[audio-proxy] direct fetch failed, trying transcode fallback: ${String(err)}`);
    }

    // 2) Fallback: transcode to a progressive Opus/WebM stream the <audio>
    //    element can play. Direct media streams (IPTV `.ts`, HLS, DASH) go
    //    through ffmpeg; sites (YouTube, SoundCloud, …) through yt-dlp. No Range
    //    support here — it's a live transcode.
    try {
      const extracted = await streamFallbackAudio(raw, { preferFfmpeg });
      res.status(200);
      res.setHeader("Content-Type", extracted.contentType);
      res.setHeader("Cache-Control", "no-store");
      res.on("close", () => extracted.destroy());
      extracted.stream.on("error", (err) => {
        console.error(`[audio-proxy] transcode stream failed: ${String(err)}`);
        res.destroy(err instanceof Error ? err : new Error(String(err)));
      });
      extracted.stream.pipe(res);
    } catch (err) {
      console.error(`[audio-proxy] transcode fallback failed: ${String(err)}`);
      if (!res.headersSent) {
        // Slot exhaustion is transient (503 + Retry-After); anything else is an
        // upstream/extraction failure for this URL (502).
        if (err instanceof TranscodeBusyError) {
          res.setHeader("Retry-After", "5");
          res.status(503).json({ error: "Server busy transcoding audio, try again shortly" });
        } else {
          res.status(502).json({ error: "Could not get audio from that URL" });
        }
      } else {
        res.destroy();
      }
    }
  });

  // Recording downloads + password-gated retrieval (recording-routes.ts).
  app.use(createRecordingRouter({ manager: recordingManager }));

  // Serve built client in production. Hashed assets (JS/CSS) are served
  // statically, but NOT index.html (`index: false`) — every page / SPA-route
  // request falls through to the handler below, which injects this instance's
  // runtime config into the HTML.
  const clientDist = path.resolve(__dirname, "../../client/dist");
  const indexHtmlPath = path.join(clientDist, "index.html");

  // Operator admin UI (/admin + /api/admin/*): reservations + live rooms. OFF
  // unless ADMIN_UI_PASSWORD is set — then /admin falls through to the SPA
  // below like any unknown route. Never linked from the client. See admin.ts.
  const ADMIN_UI_PASSWORD = process.env.ADMIN_UI_PASSWORD?.trim();
  if (ADMIN_UI_PASSWORD) {
    app.use(
      createAdminRouter({
        password: ADMIN_UI_PASSWORD,
        reservations,
        filePath: reservationsFilePath(),
        liveRooms: () =>
          Array.from(getRooms().keys())
            .map((name) => getRoomInfo(name))
            .filter((r): r is NonNullable<typeof r> => r != null),
        publicUrl: process.env.PUBLIC_URL?.trim() || undefined,
      }),
    );
  }

  app.use(express.static(clientDist, { index: false }));

  // Inject this instance's operator-configurable runtime config into the served
  // index.html so the pre-built static client picks it up with no rebuild:
  // INSTANCE_NAME (rebranding — an inline config script the client reads before
  // it mounts, see client/src/lib/branding.ts, plus the static <title>) and
  // TURN_CREDENTIAL_URL (the ephemeral-TURN minter to ask, omitted when unset so
  // the client keeps its built-in default). Read fresh per request
  // (not cached) so a client-only `pnpm build` — which changes the asset hashes
  // referenced in index.html — is picked up on the next load without a restart.
  const renderIndexHtml = (): string | null => {
    let html: string;
    try {
      html = readFileSync(indexHtmlPath, "utf8");
    } catch {
      return null; // client not built yet
    }
    // JS object literal; escape "<" so a name containing "</script>" can't break
    // out of the inline <script>. Injected right after <head> so it runs before
    // the (deferred) app bundle.
    const configJson = JSON.stringify({
      instanceName: INSTANCE_NAME,
      ...(TURN_CREDENTIAL_URL ? { turnCredentialUrl: TURN_CREDENTIAL_URL } : {}),
    }).replace(/</g, "\\u003c");
    html = html.replace(
      "<head>",
      `<head><script>window.__SONICROOM_CONFIG__=${configJson};</script>`,
    );
    const safeTitle = INSTANCE_NAME.replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    html = html.replace(/<title>[^<]*<\/title>/, `<title>${safeTitle}</title>`);
    return html;
  };

  app.get("/{*splat}", (_req, res) => {
    const html = renderIndexHtml();
    if (html == null) {
      res.status(404).type("text/plain").send("Client not built. Run `pnpm build`.");
      return;
    }
    res.type("html").send(html);
  });

  // Loopback-only "is anyone live?" for deploy.sh (status.ts).
  startStatusServer(() =>
    Array.from(getRooms().values()).map((room) => ({
      participants: room.peers.size,
      recording: recordingManager.isRecording(room.name),
      streaming: streamManager.isStreaming(room.name),
    })),
  );

  httpServer.listen(PORT, () => {
    console.log(`SonicRoom server listening on port ${PORT}`);
    // Reads (and logs) the reservations file once at startup, so a missing or
    // unreadable one is visible here rather than on the first join.
    const rs = reservations.status();
    if (rs.count === 0 && !rs.error)
      console.log("[reservations] none (see `pnpm reserve` or /admin)");
    console.log(
      ADMIN_UI_PASSWORD ? "[admin] UI enabled at /admin" : "[admin] UI off (no ADMIN_UI_PASSWORD)",
    );
    // Announcing the wrong address is the single most common reason media never
    // connects, so say out loud what ICE will hand out. Several addresses is
    // normal for a home instance (public + LAN) — see mediasoup-config.ts.
    const announced = announcedAddresses(transportOptions.listenInfos ?? []);
    if (announced.length > 0) {
      console.log(`Announcing ICE candidates on: ${announced.join(", ")}`);
    } else {
      console.warn(
        "No ANNOUNCED_IP/ANNOUNCED_IP6 set — media will only connect from this machine. " +
          "Set ANNOUNCED_IP (comma-separated for e.g. public IP + LAN IP behind NAT), " +
          "or ANNOUNCE_LOCAL_IPS=true to announce this host's own addresses.",
      );
    }
  });

  // On shutdown, close off recordings in progress (kept on disk, retrievable
  // after the restart) and tear down live streams.
  const shutdown = (signal: string) => {
    console.log(`Received ${signal}, finishing recordings and stopping streams...`);
    Promise.allSettled([recordingManager.finalizeAll(), streamManager.stopAll()]).finally(() =>
      process.exit(0),
    );
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
