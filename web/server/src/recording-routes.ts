import { Router, type Request, type Response } from "express";
import { z } from "zod";
import type { RecordingManager, SpawnedProcess, RoomRecording } from "./recording.js";
import { isVideoTrack } from "./recording.js";
import { createZipStream } from "./zip-stream.js";
import { downloadBaseName, recordingPasswordSchema } from "./recording-archive.js";
import { roomNameSchema } from "./signaling/schemas.js";
import { RateLimiter } from "./chat-util.js";
import { clientIpFromHeaders } from "./admin.js";

// Recording downloads + retrieval. Every download is keyed by the recording id
// (an unguessable capability token, handed to the room's peers allowed to
// record, or returned by /retrieve to whoever knows the room's recording
// password). Every one spawns an ffmpeg that only READS the capture files, so
// a download never interrupts a recording that is still running.

// Password guesses per client IP. scrypt already makes each one slow; this
// keeps a guesser to a handful a minute.
export const RETRIEVE_LIMIT = 10;
export const RETRIEVE_WINDOW_MS = 60_000;

const retrieveSchema = z.object({ room: roomNameSchema, password: recordingPasswordSchema });

export interface RecordingRouterDeps {
  manager: RecordingManager;
  now?: () => number;
  log?: (msg: string) => void;
}

function attachment(res: Response, fileName: string) {
  res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
}

// Stream one ffmpeg's stdout as the response; kill it if the client goes away.
function pipeProcess(res: Response, proc: SpawnedProcess, tag: string, log: (m: string) => void) {
  proc.stderr?.on("data", (d: Buffer) => log(`[${tag}] ${d.toString().trim()}`));
  proc.on("exit", (code) => {
    if (code) log(`[${tag}] ffmpeg exited with code ${code}`);
  });
  res.on("close", () => {
    try {
      proc.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  });
  proc.stdout!.pipe(res);
}

export function createRecordingRouter(deps: RecordingRouterDeps): Router {
  const { manager } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m) => console.error(m));
  const limiter = new RateLimiter(RETRIEVE_LIMIT, RETRIEVE_WINDOW_MS);
  const router = Router();

  const recordingOr404 = (req: Request, res: Response): RoomRecording | null => {
    const rec = manager.getById(String(req.params.id));
    if (!rec) res.status(404).json({ error: "No recording with that id" });
    return rec ?? null;
  };

  // Every recording of a room that the room's recording password opens. The
  // same 401 for "no such room" and "wrong password" (and the same timing —
  // see findByPassword), so it can't be used to probe which rooms recorded.
  router.post("/api/recordings/retrieve", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ip = clientIpFromHeaders(req.headers, req.socket.remoteAddress);
    if (!limiter.tryConsume(ip, now())) {
      res.setHeader("Retry-After", String(Math.ceil(RETRIEVE_WINDOW_MS / 1000)));
      res.status(429).json({ ok: false, error: "rate_limited" });
      return;
    }
    const parsed = retrieveSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: "invalid_request" });
      return;
    }
    try {
      const found = await manager.findByPassword(parsed.data.room, parsed.data.password);
      if (!found) {
        res.status(401).json({ ok: false, error: "invalid_credentials" });
        return;
      }
      res.json({ ok: true, recordings: found.map((rec) => manager.summarize(rec)) });
    } catch (err) {
      log(`[retrieve] ${String(err)}`);
      res.status(500).json({ ok: false, error: "server_error" });
    }
  });

  // Whole-call download: the Ogg/Opus mix of everyone — or, for a recording
  // that captured picture (video rooms), the MP4 grid with that mix on top.
  // `?format=audio` asks a video recording for just its sound mix.
  router.get("/api/recordings/:id/download", (req, res) => {
    const rec = recordingOr404(req, res);
    if (!rec) return;
    const mix = manager.mixByRecordingId(rec.id, { audioOnly: req.query.format === "audio" });
    if (!mix || !mix.proc.stdout) {
      res.status(404).json({ error: "Nothing captured yet" });
      return;
    }
    res.setHeader("Content-Type", mix.contentType);
    attachment(res, `${downloadBaseName(rec.room, rec.startedAt)}.${mix.container}`);
    pipeProcess(res, mix.proc, "mix", log);
  });

  // Per-track download — every participant's captured audio in its own file
  // inside one streamed .zip (no mixing). In a VIDEO room a participant's
  // entry is instead an MP4 of their picture with their own voice on it (and
  // their screen share with the share's audio) — see pairTracks. Each track is
  // padded to the full recording span (leading silence equal to its start
  // offset + trailing silence to a shared length), so the unzipped files are
  // all the same length and aligned — drop them straight into a DAW. Includes
  // tracks whose peer already left.
  router.get("/api/recordings/:id/tracks", (req, res) => {
    const rec = recordingOr404(req, res);
    if (!rec) return;
    const tracks = manager.paddedTracksByRecordingId(rec.id) ?? [];
    if (tracks.length === 0) {
      res.status(404).json({ error: "Nothing captured yet" });
      return;
    }
    res.setHeader("Content-Type", "application/zip");
    attachment(res, `${downloadBaseName(rec.room, rec.startedAt)}-tracks.zip`);

    // The zip streams entries one at a time, so at most one padding ffmpeg runs
    // at once. Track them so we can kill the in-flight one if the client aborts.
    const procs: SpawnedProcess[] = [];
    const killProcs = () => {
      for (const p of procs) {
        try {
          p.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }
    };
    const zip = createZipStream(
      tracks.map((t) => ({
        name: t.name,
        open: () => {
          const proc = manager.spawnPaddedTrack(t);
          procs.push(proc);
          proc.stderr?.on("data", (d: Buffer) => log(`[tracks] ${d.toString().trim()}`));
          if (!proc.stdout) throw new Error(`ffmpeg produced no stdout for track ${t.name}`);
          return proc.stdout;
        },
      })),
    );
    zip.on("error", (err) => {
      log(`[tracks] zip error: ${String(err)}`);
      killProcs();
      res.destroy(err instanceof Error ? err : new Error(String(err)));
    });
    res.on("close", () => {
      zip.destroy();
      killProcs();
    });
    zip.pipe(res);
  });

  // One track on its own, padded exactly like its entry in the zip. `:index`
  // is the track's position in the list /retrieve returns.
  router.get("/api/recordings/:id/tracks/:index", (req, res) => {
    const rec = recordingOr404(req, res);
    if (!rec) return;
    const index = Number(req.params.index);
    const track = Number.isInteger(index)
      ? manager.paddedTracksByRecordingId(rec.id)?.[index]
      : undefined;
    if (!track) {
      res.status(404).json({ error: "No such track" });
      return;
    }
    const proc = manager.spawnPaddedTrack(track);
    if (!proc.stdout) {
      res.status(500).json({ error: "Could not render the track" });
      return;
    }
    res.setHeader("Content-Type", isVideoTrack(track) ? "video/mp4" : "audio/ogg");
    attachment(res, `${downloadBaseName(rec.room, rec.startedAt)}-${track.name}`);
    pipeProcess(res, proc, "track", log);
  });

  return router;
}
