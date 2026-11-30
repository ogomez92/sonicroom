import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { RecordingManager, type SpawnedProcess } from "./recording.js";
import { createRecordingRouter, RETRIEVE_LIMIT } from "./recording-routes.js";
import { hashPassword, type RecordingManifest } from "./recording-archive.js";

// The recording HTTP API over a real express server, backed by a REAL
// RecordingManager loading a real on-disk archive (temp dir) — only ffmpeg is
// faked: each spawned "ffmpeg" writes its own argv to stdout, so a response
// body shows exactly which render the endpoint asked for.

class EchoProcess extends EventEmitter implements SpawnedProcess {
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  constructor(args: string[]) {
    super();
    setImmediate(() => {
      this.stdout.end(args.join(" "));
      this.emit("exit", 0, null);
    });
  }
  kill() {
    this.killed = true;
    return true;
  }
}

const AUDIO_ID = "rec_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const VIDEO_ID = "rec_bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const OTHER_ID = "rec_cccccccc-cccc-cccc-cccc-cccccccccccc";
const START = Date.parse("2026-10-29T08:00:00Z");

describe("recording routes", () => {
  const root = mkdtempSync(path.join(tmpdir(), "sonicroom-rec-routes-"));
  let server: Server;
  let base: string;
  let now = START + 60_000;

  function seed(
    id: string,
    room: string,
    password: RecordingManifest["password"],
    captures: Array<{ peerId: string; label: string; kind: "audio" | "video"; source?: string }>,
    startedAt = START,
  ) {
    const dir = path.join(root, id);
    mkdirSync(dir);
    const files = captures.map((c, i) => {
      const file = `${c.peerId}-${i}.${c.kind === "video" ? "webm" : "ogg"}`;
      writeFileSync(path.join(dir, file), Buffer.alloc(4096)); // > MIN_CAPTURE_BYTES
      return { ...c, file, startedAt: startedAt + i * 1000 };
    });
    const manifest: RecordingManifest = {
      version: 1,
      id,
      room,
      startedAt,
      finishedAt: startedAt + 30_000,
      password,
      captures: files,
    };
    writeFileSync(path.join(dir, "recording.json"), JSON.stringify(manifest));
  }

  before(async () => {
    const pw = await hashPassword("band secret");
    seed(AUDIO_ID, "band", pw, [
      { peerId: "ana", label: "Ana", kind: "audio" },
      { peerId: "ben", label: "Ben", kind: "audio" },
    ]);
    seed(
      VIDEO_ID,
      "band",
      pw,
      [
        { peerId: "ana", label: "Ana", kind: "audio", source: "voice" },
        { peerId: "ana", label: "Ana", kind: "video", source: "camera" },
      ],
      START + 3_600_000,
    );
    // Same room name, a different group and password.
    seed(OTHER_ID, "band", await hashPassword("other group"), [
      { peerId: "zoe", label: "Zoe", kind: "audio" },
    ]);

    const manager = new RecordingManager({
      rootDir: root,
      spawn: (_cmd, args) => new EchoProcess(args),
      now: () => now,
      sweepIntervalMs: 0,
      log: () => {},
    });
    await manager.loadArchive();

    const app = express();
    app.use(express.json());
    app.use(createRecordingRouter({ manager, now: () => now, log: () => {} }));
    server = createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  });

  // Each test gets its own client IP so the rate limit only bites where tested.
  let ipSeq = 0;
  const retrieve = (body: unknown, ip = `10.0.0.${++ipSeq}`) =>
    fetch(`${base}/api/recordings/retrieve`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify(body),
    });

  it("lists every recording the password opens, newest first, with their downloads", async () => {
    const res = await retrieve({ room: "band", password: "band secret" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const out = (await res.json()) as {
      ok: true;
      recordings: Array<{
        id: string;
        hasVideo: boolean;
        hasAudio: boolean;
        durationMs: number;
        expiresAt: number;
        tracks: Array<{ name: string; kind: string }>;
      }>;
    };
    assert.deepEqual(
      out.recordings.map((r) => r.id),
      [VIDEO_ID, AUDIO_ID],
    );
    const [video, audio] = out.recordings;
    assert.equal(video.hasVideo, true);
    assert.equal(audio.hasVideo, false);
    assert.equal(audio.hasAudio, true);
    assert.equal(audio.durationMs, 30_000);
    assert.equal(audio.expiresAt, START + 30_000 + 30 * 86400e3);
    assert.deepEqual(
      audio.tracks.map((t) => t.name),
      ["01-Ana.ogg", "02-Ben.ogg"],
    );
    // the camera is folded together with Ana's own voice into one MP4
    assert.deepEqual(
      video.tracks.map((t) => [t.name, t.kind]),
      [["01-Ana.mp4", "video"]],
    );
  });

  it("matches the room name case-insensitively (room names are)", async () => {
    const res = await retrieve({ room: "BAND", password: "band secret" });
    assert.equal(res.status, 200);
  });

  it("keeps another group's recordings of the same room name separate", async () => {
    const res = await retrieve({ room: "band", password: "other group" });
    const out = (await res.json()) as { recordings: Array<{ id: string }> };
    assert.deepEqual(
      out.recordings.map((r) => r.id),
      [OTHER_ID],
    );
  });

  it("answers a wrong password and an unknown room identically (401)", async () => {
    const wrong = await retrieve({ room: "band", password: "band secreT" });
    const unknown = await retrieve({ room: "nobody-here", password: "band secret" });
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    assert.deepEqual(await wrong.json(), await unknown.json());
  });

  it("rejects a malformed request (400)", async () => {
    for (const body of [{}, { room: "band" }, { room: "../x", password: "band secret" }]) {
      const res = await retrieve(body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
  });

  it(`rate-limits guesses per client IP (${RETRIEVE_LIMIT}/min)`, async () => {
    const ip = "192.0.2.77";
    for (let i = 0; i < RETRIEVE_LIMIT; i++) {
      assert.equal((await retrieve({ room: "band", password: `guess-${i}` }, ip)).status, 401);
    }
    const blocked = await retrieve({ room: "band", password: "band secret" }, ip);
    assert.equal(blocked.status, 429);
    assert.ok(blocked.headers.get("retry-after"));
    // another client is unaffected, and the window rolls over
    assert.equal((await retrieve({ room: "band", password: "band secret" })).status, 200);
    now += 61_000;
    assert.equal((await retrieve({ room: "band", password: "band secret" }, ip)).status, 200);
  });

  it("downloads the audio mix as Ogg, named after the room and start time", async () => {
    const res = await fetch(`${base}/api/recordings/${AUDIO_ID}/download`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "audio/ogg");
    assert.equal(
      res.headers.get("content-disposition"),
      'attachment; filename="sonicroom-band-20261029-0800.ogg"',
    );
    const args = await res.text();
    assert.match(args, /amix/);
    assert.match(args, /-f ogg pipe:1$/);
  });

  it("downloads a video recording as the MP4 grid, or just its sound with ?format=audio", async () => {
    const mp4 = await fetch(`${base}/api/recordings/${VIDEO_ID}/download`);
    assert.equal(mp4.headers.get("content-type"), "video/mp4");
    assert.match(mp4.headers.get("content-disposition")!, /\.mp4"$/);
    assert.match(await mp4.text(), /libx264/);

    const ogg = await fetch(`${base}/api/recordings/${VIDEO_ID}/download?format=audio`);
    assert.equal(ogg.headers.get("content-type"), "audio/ogg");
    assert.match(ogg.headers.get("content-disposition")!, /\.ogg"$/);
    const args = await ogg.text();
    assert.doesNotMatch(args, /libx264|\.webm/);
  });

  it("downloads every track as a zip", async () => {
    const res = await fetch(`${base}/api/recordings/${AUDIO_ID}/tracks`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/zip");
    assert.match(res.headers.get("content-disposition")!, /-tracks\.zip"$/);
    const zip = Buffer.from(await res.arrayBuffer());
    assert.equal(zip.readUInt32LE(0), 0x04034b50, "starts with a zip local file header");
    assert.ok(zip.includes("01-Ana.ogg") && zip.includes("02-Ben.ogg"));
  });

  it("downloads one track on its own (Ogg, or MP4 for a camera)", async () => {
    const ben = await fetch(`${base}/api/recordings/${AUDIO_ID}/tracks/1`);
    assert.equal(ben.status, 200);
    assert.equal(ben.headers.get("content-type"), "audio/ogg");
    assert.match(ben.headers.get("content-disposition")!, /-02-Ben\.ogg"$/);
    assert.match(await ben.text(), /ben-1\.ogg/);

    const cam = await fetch(`${base}/api/recordings/${VIDEO_ID}/tracks/0`);
    assert.equal(cam.headers.get("content-type"), "video/mp4");
    assert.match(cam.headers.get("content-disposition")!, /-01-Ana\.mp4"$/);
  });

  it("404s an unknown recording or track", async () => {
    for (const url of [
      `/api/recordings/rec_nope/download`,
      `/api/recordings/rec_nope/tracks`,
      `/api/recordings/${AUDIO_ID}/tracks/2`,
      `/api/recordings/${AUDIO_ID}/tracks/-1`,
      `/api/recordings/${AUDIO_ID}/tracks/1.5`,
      `/api/recordings/${AUDIO_ID}/tracks/x`,
    ]) {
      const res = await fetch(base + url);
      assert.equal(res.status, 404, url);
    }
  });
});
