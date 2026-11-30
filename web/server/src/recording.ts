import { spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir as fsMkdir,
  writeFile as fsWriteFile,
  rm as fsRm,
  readFile as fsReadFile,
  readdir as fsReaddir,
  rename as fsRename,
} from "node:fs/promises";
import { statSync } from "node:fs";
import { createSocket } from "node:dgram";
import path from "node:path";
import type { RtpParameters, RtpCapabilities } from "mediasoup/types";
import {
  PortAllocator,
  buildSdp,
  sdpParamsFromRtp,
  buildCaptureArgs,
  buildMixArgs,
  buildPadArgs,
  buildTrackMp4Args,
  buildVideoMixArgs,
  captureExtension,
  computeDelayMs,
  pairTracks,
  trackFileName,
  type MixInput,
  type RecorderMeta,
  type TrackKind,
  type TrackSource,
} from "./recording-util.js";
import {
  MANIFEST_FILE,
  burnPasswordCheck,
  isExpired,
  parseManifest,
  recordingsDir,
  resolveRetention,
  verifyPassword,
  type PasswordHash,
  type RecordingManifest,
  type RecordingSummary,
} from "./recording-archive.js";

// A capture that received no RTP — a muted/silent producer, or one whose peer
// never actually sent — still leaves a tiny header-only Ogg/Opus file on disk
// (~158 bytes: the OpusHead + OpusTags pages, no audio). ffmpeg cannot open
// such a file ("End of file") and, fatally, that aborts the WHOLE mix (exit
// 187) so the download comes back empty — the room records "no audio" whenever
// anyone happened to be muted. We therefore require a capture to be safely
// larger than a bare header before it's fed to the mix or the per-track zip.
// 1 KiB is far above any header yet far below any real capture (even a fraction
// of a second of Opus is several KB), so this only ever drops audio-less
// tracks, never real audio.
export const MIN_CAPTURE_BYTES = 1024;

// --- Minimal structural interfaces -----------------------------------------
// We depend only on the slices of mediasoup / child_process / fs that we use,
// so the manager can be driven by fakes in tests. The real mediasoup Router,
// PlainTransport and Consumer satisfy these structurally.

export interface SpawnedProcess {
  pid?: number;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
}

export interface RtpConsumer {
  id: string;
  kind: string;
  rtpParameters: RtpParameters;
  // Whether the upstream producer is paused (its peer is muted), and the event
  // mediasoup fires when it resumes. Recording waits on these so a capture is
  // never started for a producer that is sending nothing (see startRecorder).
  producerPaused?: boolean;
  on?(event: "producerresume", listener: () => void): unknown;
  resume(): Promise<void>;
  close(): void;
  // Video only. mediasoup asks the producer for a fresh keyframe so the capture
  // starts on a decodable frame instead of waiting out the producer's own
  // keyframe interval (which would cost seconds of black at the head).
  requestKeyFrame?(): Promise<void>;
}

export interface RtpPlainTransport {
  connect(params: { ip: string; port: number }): Promise<void>;
  consume(params: {
    producerId: string;
    rtpCapabilities: RtpCapabilities;
    paused?: boolean;
  }): Promise<RtpConsumer>;
  close(): void;
}

export interface RecordingRouter {
  rtpCapabilities: RtpCapabilities;
  createPlainTransport(opts: {
    listenInfo: { protocol: "udp"; ip: string };
    rtcpMux: boolean;
    comedia: boolean;
  }): Promise<RtpPlainTransport>;
}

export interface RecordingDeps {
  spawn: (command: string, args: string[]) => SpawnedProcess;
  now: () => number;
  mkdir: (dir: string) => Promise<void>;
  writeFile: (file: string, data: string) => Promise<void>;
  rm: (dir: string) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  readFile: (file: string) => Promise<string>;
  // Names of the entries in a directory ([] if it doesn't exist).
  listDir: (dir: string) => Promise<string[]>;
  fileSize: (file: string) => number;
  // Last-modified time in ms, 0 if the file is missing.
  fileMtime: (file: string) => number;
  sleep: (ms: number) => Promise<void>;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  // Where every recording keeps its captures + manifest, one directory each.
  rootDir: string;
  ports: PortAllocator;
  // Whether a capture port (and port+1, which ffmpeg opens for RTCP) can be
  // bound right now. Another process may hold one: above all a capture left
  // running by a previous server process (crash, kill -9), still draining its
  // input after a restart. A capture launched on a held port fails to bind and
  // would leave that person out of the recording.
  portFree: (port: number) => Promise<boolean>;
  ffmpegPath: string;
  rtpListenIp: string;
  // ms to wait after spawning the capture ffmpeg (so it binds its UDP port)
  // before resuming the consumer, to avoid losing the first packets.
  resumeDelayMs: number;
  // How long a finished recording stays retrievable before it's deleted, and
  // how often that's checked (a 30-day setTimeout would overflow anyway).
  retentionMs: number;
  sweepIntervalMs: number;
  log: (msg: string) => void;
}

export interface ProducerInfo {
  producerId: string;
  peerId: string;
  // Display name of the producing peer and the track's source ("voice" |
  // "music" | "share"), if known. Purely cosmetic — used to name the files in
  // the per-track download. Captured up front so a left peer's track keeps its
  // name even after the peer is gone.
  label?: string;
  source?: string;
  // VIDEO ROOMS ONLY (source "camera" / "screen"). Defaults to "audio", so
  // every audio-room caller is unchanged.
  kind?: TrackKind;
}

// One capture segment on disk: what the mix and the per-track download read.
// A live recorder is one too (its current segment); finished segments, and
// every capture of a recording loaded back from disk, are plain records.
export interface CaptureFile {
  peerId: string;
  label?: string;
  source?: string;
  kind: TrackKind;
  filePath: string;
  // When this segment began receiving (≈ its first packet), which is what
  // aligns it in the mix.
  startedAt: number;
}

interface ProducerRecorder extends CaptureFile {
  producerId: string;
  port: number;
  sdpPath: string;
  // File stem shared by every segment of this producer's capture.
  base: string;
  // Which capture segment `filePath` is. A producer normally has one; a new one
  // starts only if a capture that had already recorded media dies on its own
  // (see onCaptureExit), so what it got is kept rather than overwritten.
  segment: number;
  // `startedAt` (from CaptureFile): until the first launch, when the recorder
  // was set up.
  transport: RtpPlainTransport;
  consumer: RtpConsumer;
  // The running capture. Absent while waiting for a paused (muted) producer to
  // resume, or after a capture ended and before its relaunch.
  ffmpeg?: SpawnedProcess;
  // When `ffmpeg` was spawned, to tell a timeout from a capture that failed.
  launchedAt: number;
  launching: boolean;
  // Set by stopRecorder: any capture exit from here on is expected.
  stopped: boolean;
}

// ffmpeg's SDP/RTP input gives up after 10 s without a packet (20 s if none
// ever arrived). A capture that exits sooner didn't time out, it failed (bad
// SDP, spawn error, …), and relaunching it straight away would only spin. It
// waits for the producer's next resume instead.
export const MIN_RESTART_LIFETIME_MS = 5000;

// One captured track in the per-track download: the on-disk file and the name
// it should carry inside the zip.
export interface TrackFile {
  path: string;
  name: string;
}

// A per-track download entry expanded with the timing needed to pad it to the
// full recording span: leading silence equal to its start offset, and a shared
// total length so every track comes out the same size and aligned (see
// buildPadArgs).
export interface PaddedTrack extends TrackFile {
  delayMs: number;
  totalMs: number;
}

// VIDEO ROOMS ONLY: a per-track entry that carries picture, rendered as an MP4
// (see buildTrackMp4Args) instead of an Ogg. `audio` is the sound muxed onto it
// — the peer's voice under their camera, the share's audio under their screen —
// and is absent only for a genuinely silent picture.
export interface PaddedVideoTrack {
  name: string;
  totalMs: number;
  video: TrackSource;
  audio?: TrackSource;
}

// One entry of the per-track download. Audio rooms only ever produce the first.
export type PaddedEntry = PaddedTrack | PaddedVideoTrack;

export function isVideoTrack(entry: PaddedEntry): entry is PaddedVideoTrack {
  return "video" in entry;
}

// The container the whole-call download comes out in. Ogg/Opus for an audio
// room (unchanged); MP4 once a recording captured any picture.
export type MixContainer = "ogg" | "mp4";

export interface MixResult {
  proc: SpawnedProcess;
  container: MixContainer;
  contentType: string;
}

export type RecordingStatus = "recording" | "finished";

export interface RoomRecording {
  id: string;
  // The (canonical, lowercase) room it was made in — what retrieval matches on.
  room: string;
  dir: string;
  startedAt: number;
  // When the recording was finalized (stopped). Unset while still recording.
  // Used to fix the total span when padding the per-track download, so the
  // tracks of a finished recording all share the same length regardless of
  // when the zip is downloaded — and it starts the retention clock.
  finishedAt?: number;
  // The room's recording password (hash). Every recording made while the room
  // lives shares the same one, so one password retrieves them all.
  password: PasswordHash;
  // Only while recording: a recording loaded back from disk has no router.
  router: RecordingRouter | null;
  recorders: Map<string, ProducerRecorder>;
  // Finished capture segments: recorders whose producer went away mid-recording
  // (peer left, stopped sharing, etc.), segments a capture rolled over from,
  // and every capture of a recording loaded from disk. The files are kept so
  // the already-recorded audio is still part of the mix and the per-track
  // download — we never drop a track just because its peer left before the end.
  captures: CaptureFile[];
  status: RecordingStatus;
  closing: boolean;
  // Manifest writes, chained so they land in order.
  saving: Promise<void>;
}

function safeId(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function captureOf(r: CaptureFile): CaptureFile {
  return {
    peerId: r.peerId,
    label: r.label,
    source: r.source,
    kind: r.kind,
    filePath: r.filePath,
    startedAt: r.startedAt,
  };
}

// Try to bind UDP `port` and `port + 1` on `ip`, then let go of them.
function udpPairFree(ip: string, port: number): Promise<boolean> {
  const tryBind = (p: number) =>
    new Promise<boolean>((resolve) => {
      const sock = createSocket("udp4");
      sock.once("error", () => {
        sock.close();
        resolve(false);
      });
      sock.bind(p, ip, () => sock.close(() => resolve(true)));
    });
  return tryBind(port).then((ok) => (ok ? tryBind(port + 1) : false));
}

// How many held ports a recorder skips before giving up.
const MAX_PORT_PROBES = 32;

export function createDefaultDeps(overrides: Partial<RecordingDeps> = {}): RecordingDeps {
  return {
    spawn: (command, args) => nodeSpawn(command, args, { stdio: ["ignore", "pipe", "pipe"] }),
    now: () => Date.now(),
    mkdir: (dir) => fsMkdir(dir, { recursive: true }).then(() => undefined),
    writeFile: (file, data) => fsWriteFile(file, data),
    rm: (dir) => fsRm(dir, { recursive: true, force: true }),
    rename: (from, to) => fsRename(from, to),
    readFile: (file) => fsReadFile(file, "utf8"),
    listDir: (dir) => fsReaddir(dir).catch(() => []),
    fileSize: (file) => {
      try {
        return statSync(file).size;
      } catch {
        return 0;
      }
    },
    fileMtime: (file) => {
      try {
        return statSync(file).mtimeMs;
      } catch {
        return 0;
      }
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    setTimer: (fn, ms) => {
      const t = setTimeout(fn, ms);
      // don't keep the process alive just for a cleanup timer
      (t as { unref?: () => void }).unref?.();
      return t;
    },
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    rootDir: recordingsDir(),
    ports: new PortAllocator(),
    portFree: (port) => udpPairFree("127.0.0.1", port),
    ffmpegPath: process.env.FFMPEG_PATH || "ffmpeg",
    rtpListenIp: "127.0.0.1",
    resumeDelayMs: 250,
    retentionMs: resolveRetention().ms,
    sweepIntervalMs: 60 * 60 * 1000,
    log: (msg) => console.log(`[recording] ${msg}`),
    ...overrides,
  };
}

export class RecordingManager {
  private readonly deps: RecordingDeps;
  // Every recording still on disk, live or finished, by id.
  private readonly byId = new Map<string, RoomRecording>();
  // Each live room's latest recording (the one its toolbar offers). Dropped
  // when the room empties — the recording itself stays in `byId`.
  private readonly current = new Map<string, RoomRecording>();
  private sweepHandle: unknown = null;

  // Set by the signaling layer so the manager can tell a room when its latest
  // recording expired (so clients hide the stale link).
  onExpire?: (roomName: string, recordingId: string) => void;

  constructor(deps: Partial<RecordingDeps> = {}) {
    this.deps = createDefaultDeps(deps);
  }

  // True only while actively capturing — this is what pins the room to SFU.
  // A finished-but-downloadable recording does NOT count.
  isRecording(roomName: string): boolean {
    return this.current.get(roomName)?.status === "recording";
  }

  // The room's latest recording (in progress, or finished while the room lives).
  getRecording(roomName: string): RoomRecording | undefined {
    return this.current.get(roomName);
  }

  getById(recordingId: string): RoomRecording | undefined {
    return this.byId.get(recordingId);
  }

  // Begin recording a room. Starts one capture per existing producer; later
  // producers are added via addProducer(). Idempotent while active. A previous,
  // finished recording of the room is KEPT (it stays retrievable with the same
  // password); the new one just becomes the room's current recording.
  async start(
    roomName: string,
    router: RecordingRouter,
    producers: ProducerInfo[],
    password: PasswordHash,
  ): Promise<RoomRecording> {
    const existing = this.current.get(roomName);
    if (existing?.status === "recording") return existing;

    const startedAt = this.deps.now();
    // Random id: the download URLs are unauthenticated and rely on this being
    // an unguessable capability token (a timestamp-based id is enumerable).
    const id = `rec_${randomUUID()}`;
    const dir = path.join(this.deps.rootDir, id);

    const rec: RoomRecording = {
      id,
      room: roomName,
      dir,
      startedAt,
      password,
      router,
      recorders: new Map(),
      captures: [],
      status: "recording",
      closing: false,
      saving: Promise.resolve(),
    };
    // Claim the room slot BEFORE the first await below — two concurrent
    // start() calls could otherwise both pass the checks above, and the
    // losing recording would be orphaned with its ffmpeg processes and
    // ports never released.
    this.current.set(roomName, rec);
    this.byId.set(id, rec);
    try {
      await this.deps.mkdir(dir);
    } catch (err) {
      this.current.delete(roomName);
      this.byId.delete(id);
      throw err;
    }
    this.persist(rec);
    this.deps.log(`started ${id} for room "${roomName}" (${producers.length} producer(s))`);

    for (const info of producers) {
      await this.startRecorder(rec, info);
    }
    return rec;
  }

  // Add a producer to an in-progress recording (a new speaker, or a producer
  // that came online after a P2P→SFU switch). No-op unless actively recording.
  async addProducer(roomName: string, info: ProducerInfo): Promise<void> {
    const rec = this.current.get(roomName);
    if (!rec || rec.status !== "recording" || rec.closing) return;
    if (rec.recorders.has(info.producerId)) return;
    await this.startRecorder(rec, info);
  }

  // Stop capturing a single producer (it closed / its peer left). The already
  // captured audio stays on disk AND in the recording (moved to captures) so
  // it's still included in the mix and the per-track download. No-op once a
  // recording is finished (its files must be preserved for download).
  async removeProducer(roomName: string, producerId: string): Promise<void> {
    const rec = this.current.get(roomName);
    if (!rec || rec.status !== "recording") return;
    const recorder = rec.recorders.get(producerId);
    if (!recorder) return;
    rec.recorders.delete(producerId);
    rec.captures.push(captureOf(recorder));
    this.stopRecorder(recorder);
    this.persist(rec);
  }

  // Every capture that belongs to this recording — still-live recorders plus
  // finished segments — in chronological (start) order.
  private allCaptures(rec: RoomRecording): CaptureFile[] {
    return [...rec.recorders.values(), ...rec.captures].sort((a, b) => a.startedAt - b.startedAt);
  }

  private usable(c: CaptureFile): boolean {
    return this.deps.fileSize(c.filePath) >= MIN_CAPTURE_BYTES;
  }

  // Current per-producer SOUND files with their start offsets, for mixing.
  // Includes producers that already left — their captured audio is still part
  // of the mix. Picture captures (video rooms) are excluded: they go through
  // the video mixer instead.
  private mixInputsOf(rec: RoomRecording): MixInput[] {
    return this.allCaptures(rec)
      .filter((r) => r.kind === "audio")
      .map((r) => ({
        path: r.filePath,
        delayMs: computeDelayMs(rec.startedAt, r.startedAt),
      }));
  }

  getMixInputs(roomName: string): MixInput[] {
    const rec = this.current.get(roomName);
    return rec ? this.mixInputsOf(rec) : [];
  }

  // Did this recording capture any picture? False for every audio room, which
  // is what keeps the audio-only download paths below exactly as they were.
  private hasVideo(rec: RoomRecording): boolean {
    return this.allCaptures(rec).some((r) => r.kind === "video");
  }

  // Captures whose file actually holds media, as the pure pairing helper wants
  // them. Header-only/missing captures are dropped here (see MIN_CAPTURE_BYTES)
  // so a camera that never sent a frame degrades the entry to plain audio
  // instead of producing an MP4 ffmpeg can't open.
  private usableRecorderMeta(rec: RoomRecording): RecorderMeta[] {
    return this.allCaptures(rec)
      .filter((r) => this.usable(r))
      .map((r) => ({
        peerId: r.peerId,
        label: r.label,
        source: r.source,
        kind: r.kind,
        path: r.filePath,
        delayMs: computeDelayMs(rec.startedAt, r.startedAt),
      }));
  }

  // Full span of a recording: start → stop, or → now while still running.
  private spanMs(rec: RoomRecording): number {
    return Math.max(0, (rec.finishedAt ?? this.deps.now()) - rec.startedAt);
  }

  // Per-track files (live + already-left producers) with friendly, unique names
  // for the "download every track on its own" zip (trackFileName reads each
  // capture's kind, so a picture capture is listed as .mp4). Header-only/missing
  // captures (a silent producer, or a recorder that failed to start) are
  // skipped so the zip has no dead entries — see MIN_CAPTURE_BYTES.
  private trackFilesOf(rec: RoomRecording): TrackFile[] {
    return this.allCaptures(rec)
      .map((r, i) => ({ path: r.filePath, name: trackFileName(r, i) }))
      .filter((t) => this.deps.fileSize(t.path) >= MIN_CAPTURE_BYTES);
  }

  getTrackFiles(roomName: string): TrackFile[] {
    const rec = this.current.get(roomName);
    return rec ? this.trackFilesOf(rec) : [];
  }

  // Same as getTrackFiles(), addressed by the (hard-to-guess) recording id.
  tracksByRecordingId(recordingId: string): TrackFile[] | null {
    const rec = this.byId.get(recordingId);
    return rec ? this.trackFilesOf(rec) : null;
  }

  // Like trackFilesOf(), but each entry also carries the timing to pad it to
  // the full recording span — leading silence equal to its start offset, and a
  // shared total length (recording start → finish, or → now while still
  // recording) — so the per-track zip unpacks to equal-length, time-aligned
  // files that drop straight into a DAW. Same MIN_CAPTURE_BYTES filtering.
  private paddedTracksOf(rec: RoomRecording): PaddedEntry[] {
    const totalMs = this.spanMs(rec);

    // VIDEO ROOMS ONLY. Once anything captured picture, each person's camera is
    // folded together with their own voice (and their screen with the share's
    // audio) into one MP4 entry — see pairTracks. Everything else in the room
    // still comes out as its own audio file.
    if (this.hasVideo(rec)) {
      return pairTracks(this.usableRecorderMeta(rec)).map((entry) =>
        entry.video
          ? { name: entry.name, totalMs, video: entry.video, audio: entry.audio }
          : {
              name: entry.name,
              path: entry.audio!.path,
              delayMs: entry.audio!.delayMs,
              totalMs,
            },
      );
    }

    return this.allCaptures(rec)
      .map((r, i) => ({
        path: r.filePath,
        name: trackFileName(r, i),
        delayMs: computeDelayMs(rec.startedAt, r.startedAt),
        totalMs,
      }))
      .filter((t) => this.deps.fileSize(t.path) >= MIN_CAPTURE_BYTES);
  }

  getPaddedTracks(roomName: string): PaddedEntry[] {
    const rec = this.current.get(roomName);
    return rec ? this.paddedTracksOf(rec) : [];
  }

  // Same as getPaddedTracks(), addressed by the recording id the download URL
  // carries. Works for active, finished and archived recordings.
  paddedTracksByRecordingId(recordingId: string): PaddedEntry[] | null {
    const rec = this.byId.get(recordingId);
    return rec ? this.paddedTracksOf(rec) : null;
  }

  // Spawn a one-shot ffmpeg that streams one padded, time-aligned track to its
  // stdout — Ogg/Opus for a sound track, MP4 (picture + that person's own
  // sound) for a video-room track that has picture. Used per entry by the
  // per-track zip download and the single-track download; the source capture
  // files are read but never modified, so live captures are unaffected.
  spawnPaddedTrack(track: PaddedEntry): SpawnedProcess {
    const args = isVideoTrack(track)
      ? buildTrackMp4Args({ video: track.video, audio: track.audio, totalMs: track.totalMs })
      : buildPadArgs(track);
    return this.deps.spawn(this.deps.ffmpegPath, args);
  }

  // Spawn a one-shot ffmpeg that mixes the capture files into a single
  // Ogg/Opus stream on stdout. Capture processes (if still running) are never
  // interrupted. Files that don't exist yet, are empty, or hold only an Opus
  // header with no audio (a muted/silent producer — see MIN_CAPTURE_BYTES) are
  // skipped: ffmpeg can't open a header-only file and would abort the entire
  // mix, so one silent stream must not be able to zero out the whole download.
  // Returns null if there's nothing with audio to mix.
  private mixAudio(rec: RoomRecording): MixResult | null {
    const inputs = this.mixInputsOf(rec).filter(
      (i) => this.deps.fileSize(i.path) >= MIN_CAPTURE_BYTES,
    );
    if (inputs.length === 0) return null;
    const args = buildMixArgs(inputs);
    this.deps.log(`mixing ${inputs.length} stream(s) for ${rec.id} (room "${rec.room}")`);
    return {
      proc: this.deps.spawn(this.deps.ffmpegPath, args),
      container: "ogg",
      contentType: "audio/ogg",
    };
  }

  mix(roomName: string): SpawnedProcess | null {
    const rec = this.current.get(roomName);
    if (!rec) return null;
    return (this.hasVideo(rec) ? this.mixVideo(rec) : this.mixAudio(rec))?.proc ?? null;
  }

  // VIDEO ROOMS ONLY. Whole-call MP4: every camera/screen laid out in a grid
  // over black, with the room's whole audio mix on top. Returns null if nothing
  // usable was captured.
  private mixVideo(rec: RoomRecording): MixResult | null {
    const usable = this.usableRecorderMeta(rec);
    const video: TrackSource[] = usable
      .filter((r) => r.kind === "video")
      .map((r) => ({ path: r.path, delayMs: r.delayMs }));
    const audio: TrackSource[] = usable
      .filter((r) => r.kind === "audio")
      .map((r) => ({ path: r.path, delayMs: r.delayMs }));
    if (video.length === 0) return null;
    const args = buildVideoMixArgs({ video, audio, totalMs: this.spanMs(rec) });
    this.deps.log(
      `mixing ${video.length} picture(s) + ${audio.length} sound track(s) to MP4 for ${rec.id}`,
    );
    return {
      proc: this.deps.spawn(this.deps.ffmpegPath, args),
      container: "mp4",
      contentType: "video/mp4",
    };
  }

  // The whole-call download, addressed by the (hard-to-guess) recording id the
  // download URL carries, reporting the container it produced so the HTTP
  // layer can label it. A recording with picture comes out as the MP4 grid
  // unless `audioOnly` asks for just its sound mix. Works for active, finished
  // and archived recordings.
  mixByRecordingId(recordingId: string, opts: { audioOnly?: boolean } = {}): MixResult | null {
    const rec = this.byId.get(recordingId);
    if (!rec) return null;
    return this.hasVideo(rec) && !opts.audioOnly ? this.mixVideo(rec) : this.mixAudio(rec);
  }

  // What the retrieve dialog lists for one recording.
  summarize(rec: RoomRecording): RecordingSummary {
    const usable = this.usableRecorderMeta(rec);
    return {
      id: rec.id,
      room: rec.room,
      status: rec.status,
      startedAt: rec.startedAt,
      finishedAt: rec.finishedAt ?? null,
      expiresAt: rec.finishedAt != null ? rec.finishedAt + this.deps.retentionMs : null,
      durationMs: this.spanMs(rec),
      hasAudio: usable.some((r) => r.kind === "audio"),
      hasVideo: usable.some((r) => r.kind === "video"),
      tracks: this.paddedTracksOf(rec).map((t, index) => ({
        index,
        name: t.name,
        kind: isVideoTrack(t) ? "video" : "audio",
      })),
    };
  }

  // Every recording of `roomName` that `password` opens, newest first, or null
  // when none does (no recordings, or the wrong password — indistinguishable
  // on purpose, timing included). A room name can be reused by unrelated
  // groups over the retention window; each group's recordings carry their own
  // password, so one group's password never opens another's.
  async findByPassword(roomName: string, password: string): Promise<RoomRecording[] | null> {
    const candidates = [...this.byId.values()].filter((r) => r.room === roomName && !r.closing);
    // Recordings made while one room lived share a hash; check each once.
    const verdicts = new Map<string, Promise<boolean>>();
    for (const rec of candidates) {
      const key = `${rec.password.salt}:${rec.password.hash}`;
      if (!verdicts.has(key)) verdicts.set(key, verifyPassword(password, rec.password));
    }
    if (verdicts.size === 0) await burnPasswordCheck(password);
    const matches: RoomRecording[] = [];
    for (const rec of candidates) {
      if (await verdicts.get(`${rec.password.salt}:${rec.password.hash}`)) matches.push(rec);
    }
    if (matches.length === 0) return null;
    return matches.sort((a, b) => b.startedAt - a.startedAt);
  }

  // Stop capturing but KEEP the recording. Closes every capture (SIGINT
  // finalizes the Ogg trailer), releases transports/ports, and keeps the files
  // on disk for the retention period.
  async finalize(roomName: string): Promise<RoomRecording | null> {
    const rec = this.current.get(roomName);
    if (!rec || rec.status !== "recording") return null;

    rec.status = "finished";
    rec.finishedAt = this.deps.now();
    for (const recorder of rec.recorders.values()) {
      this.stopRecorder(recorder);
    }
    rec.router = null;
    this.persist(rec);
    this.deps.log(`finalized ${rec.id} for room "${roomName}" (kept for retrieval)`);
    return rec;
  }

  // The room is going away (its last peer left): finish any recording in
  // progress and forget the room's pointer. The recordings themselves stay on
  // disk, retrievable with the room's password, until they expire.
  async release(roomName: string): Promise<void> {
    await this.finalize(roomName);
    this.current.delete(roomName);
  }

  // Delete one recording for good: kill any live captures, release ports/
  // transports, and remove its directory.
  async discard(recordingId: string): Promise<void> {
    const rec = this.byId.get(recordingId);
    if (!rec) return;
    rec.closing = true;
    this.byId.delete(recordingId);
    if (this.current.get(rec.room) === rec) this.current.delete(rec.room);

    // If still actively recording, captures are live and must be killed.
    for (const recorder of rec.recorders.values()) {
      this.stopRecorder(recorder);
    }
    rec.recorders.clear();

    await rec.saving;
    try {
      await this.deps.rm(rec.dir);
    } catch (err) {
      this.deps.log(`failed to remove ${rec.dir}: ${String(err)}`);
    }
    this.deps.log(`discarded ${rec.id} for room "${rec.room}"`);
  }

  // Delete every finished recording past its retention period. A room that
  // is still live and showing that recording is told (onExpire).
  async sweepExpired(): Promise<void> {
    const now = this.deps.now();
    for (const rec of [...this.byId.values()]) {
      if (!isExpired(rec, now, this.deps.retentionMs)) continue;
      const wasCurrent = this.current.get(rec.room) === rec;
      await this.discard(rec.id);
      if (wasCurrent) this.onExpire?.(rec.room, rec.id);
    }
  }

  // Startup: pick up every recording left on disk by an earlier run, then keep
  // sweeping expired ones. A recording whose manifest still says "running" was
  // cut off by a crash or restart — its captures are complete up to that
  // moment (streamable Ogg/WebM), so it is closed off at the last write.
  async loadArchive(): Promise<void> {
    const { deps } = this;
    let loaded = 0;
    for (const name of await deps.listDir(deps.rootDir)) {
      const dir = path.join(deps.rootDir, name);
      let manifest: RecordingManifest | null = null;
      try {
        manifest = parseManifest(await deps.readFile(path.join(dir, MANIFEST_FILE)));
      } catch {
        /* no manifest: not a recording directory (or a half-written one) */
      }
      if (!manifest || manifest.id !== name) {
        deps.log(`skipping ${dir}: no valid ${MANIFEST_FILE}`);
        continue;
      }
      if (this.byId.has(manifest.id)) continue;
      const captures: CaptureFile[] = manifest.captures.map((c) => ({
        peerId: c.peerId,
        label: c.label,
        source: c.source,
        kind: c.kind,
        filePath: path.join(dir, c.file),
        startedAt: c.startedAt,
      }));
      const rec: RoomRecording = {
        id: manifest.id,
        room: manifest.room,
        dir,
        startedAt: manifest.startedAt,
        finishedAt: manifest.finishedAt ?? undefined,
        password: manifest.password,
        router: null,
        recorders: new Map(),
        captures,
        status: "finished",
        closing: false,
        saving: Promise.resolve(),
      };
      if (manifest.finishedAt == null) {
        rec.finishedAt = Math.max(
          manifest.startedAt,
          ...captures.map((c) => deps.fileMtime(c.filePath)),
        );
        this.persist(rec);
        deps.log(`recovered interrupted recording ${rec.id} (room "${rec.room}")`);
      }
      this.byId.set(rec.id, rec);
      loaded++;
    }
    deps.log(`${loaded} recording(s) on disk in ${deps.rootDir}`);
    await this.sweepExpired();
    this.scheduleSweep();
  }

  private scheduleSweep(): void {
    if (this.deps.sweepIntervalMs <= 0) return;
    if (this.sweepHandle) this.deps.clearTimer(this.sweepHandle);
    this.sweepHandle = this.deps.setTimer(() => {
      this.sweepHandle = null;
      void this.sweepExpired()
        .catch((err) => this.deps.log(`sweep failed: ${String(err)}`))
        .finally(() => this.scheduleSweep());
    }, this.deps.sweepIntervalMs);
  }

  // Server shutdown: finish every recording in progress (SIGINT closes each
  // capture cleanly) and wait for the manifests to land. Nothing is deleted —
  // the recordings are retrievable again after the restart.
  async finalizeAll(): Promise<void> {
    if (this.sweepHandle) this.deps.clearTimer(this.sweepHandle);
    this.sweepHandle = null;
    for (const room of [...this.current.keys()]) await this.finalize(room);
    await Promise.all([...this.byId.values()].map((r) => r.saving));
  }

  // Write the manifest (atomically: temp file + rename). Chained per recording
  // so an older snapshot can never land after a newer one. Never throws.
  private persist(rec: RoomRecording): void {
    const write = async () => {
      if (rec.closing) return;
      const manifest: RecordingManifest = {
        version: 1,
        id: rec.id,
        room: rec.room,
        startedAt: rec.startedAt,
        finishedAt: rec.finishedAt ?? null,
        password: rec.password,
        captures: this.allCaptures(rec).map((c) => ({
          peerId: c.peerId,
          label: c.label,
          source: c.source,
          kind: c.kind,
          file: path.basename(c.filePath),
          startedAt: c.startedAt,
        })),
      };
      const file = path.join(rec.dir, MANIFEST_FILE);
      await this.deps.writeFile(`${file}.tmp`, JSON.stringify(manifest, null, 2) + "\n");
      await this.deps.rename(`${file}.tmp`, file);
    };
    rec.saving = rec.saving
      .then(write)
      .catch((err) => this.deps.log(`failed to save ${rec.id} manifest: ${String(err)}`));
  }

  // --- internals ----------------------------------------------------------

  private isLive(rec: RoomRecording): boolean {
    return !rec.closing && rec.status === "recording";
  }

  // Set up one producer's capture: a PlainTransport + paused consumer feeding a
  // local UDP port, and the SDP ffmpeg reads it through. The ffmpeg itself is
  // started by launchCapture, and only once the producer is actually sending:
  // ffmpeg exits for good after ~20 s without a single packet, so a capture
  // started for a MUTED producer used to die before they ever unmuted, and
  // that person was silently missing from the whole recording.
  private async startRecorder(rec: RoomRecording, info: ProducerInfo): Promise<void> {
    const { deps } = this;
    let port: number | undefined;
    let transport: RtpPlainTransport | undefined;
    let consumer: RtpConsumer | undefined;
    let recorder: ProducerRecorder;
    try {
      const router = rec.router;
      if (!router) throw new Error("recording is not live");
      port = await this.allocateFreePort();
      transport = await router.createPlainTransport({
        listenInfo: { protocol: "udp", ip: deps.rtpListenIp },
        rtcpMux: true,
        comedia: false,
      });
      await transport.connect({ ip: deps.rtpListenIp, port });

      consumer = await transport.consume({
        producerId: info.producerId,
        rtpCapabilities: router.rtpCapabilities,
        paused: true,
      });

      const kind: TrackKind = info.kind ?? "audio";
      const sdp = buildSdp(sdpParamsFromRtp(consumer.rtpParameters, port));
      const base = `${safeId(info.peerId)}__${safeId(info.producerId)}`;
      const sdpPath = path.join(rec.dir, `${base}.sdp`);
      await deps.writeFile(sdpPath, sdp);
      // Bail out if the recording was torn down while we were setting up.
      if (!this.isLive(rec)) throw new Error("recording closed during recorder startup");

      recorder = {
        producerId: info.producerId,
        peerId: info.peerId,
        label: info.label,
        source: info.source,
        kind,
        port,
        sdpPath,
        base,
        segment: 1,
        filePath: path.join(rec.dir, `${base}.${captureExtension(kind)}`),
        startedAt: deps.now(),
        transport,
        consumer,
        launchedAt: 0,
        launching: false,
        stopped: false,
      };
      // Registered before any capture runs, so removeProducer/finalize/discard
      // own its teardown from here on, whether or not it ever launches.
      rec.recorders.set(info.producerId, recorder);
    } catch (err) {
      // Clean up any partially-created resources for this producer.
      try {
        consumer?.close();
      } catch {
        /* ignore */
      }
      try {
        transport?.close();
      } catch {
        /* ignore */
      }
      if (port !== undefined) deps.ports.release(port);
      deps.log(`failed to record producer ${info.producerId}: ${String(err)}`);
      return;
    }

    // A no-op while a capture is running (an ordinary unmute mid-recording).
    recorder.consumer.on?.("producerresume", () => void this.launchCapture(rec, recorder));
    if (recorder.consumer.producerPaused) {
      deps.log(
        `producer ${info.producerId} (peer ${info.peerId}) is paused (muted); ` +
          `its capture starts when it resumes`,
      );
      return;
    }
    await this.launchCapture(rec, recorder);
  }

  // The next capture port nothing else is holding (see RecordingDeps.portFree).
  // A held one is handed straight back, so the allocator's cursor moves past
  // it and it is tried again only once the range wraps around.
  private async allocateFreePort(): Promise<number> {
    const { deps } = this;
    for (let i = 0; i < MAX_PORT_PROBES; i++) {
      const port = deps.ports.allocate();
      if (await deps.portFree(port)) return port;
      deps.ports.release(port);
      deps.log(`port ${port} is held by another process; skipping it`);
    }
    throw new Error("no free capture port");
  }

  // Start (or restart) the ffmpeg for a recorder and let media flow into it.
  // Never throws; it's also called from mediasoup's producerresume event.
  private async launchCapture(rec: RoomRecording, r: ProducerRecorder): Promise<void> {
    const { deps } = this;
    if (r.ffmpeg || r.launching || r.stopped || !this.isLive(rec)) return;
    r.launching = true;
    let ffmpeg: SpawnedProcess | undefined;
    try {
      ffmpeg = deps.spawn(deps.ffmpegPath, buildCaptureArgs(r.sdpPath, r.filePath, r.kind));
      const proc = ffmpeg;
      r.ffmpeg = proc;
      r.launchedAt = deps.now();
      const tag = r.segment > 1 ? `${r.base}#${r.segment}` : r.base;
      proc.stderr?.on("data", (d: Buffer) => {
        const line = d.toString().trim();
        if (line) deps.log(`ffmpeg[${tag}]: ${line}`);
      });
      proc.on("exit", (code, signal) => {
        deps.log(`ffmpeg[${tag}] exited code=${code} signal=${signal}`);
        this.onCaptureExit(rec, r, proc);
      });

      // Let ffmpeg bind its UDP port before media starts flowing.
      if (deps.resumeDelayMs > 0) await deps.sleep(deps.resumeDelayMs);
      // Stopped (stopRecorder already killed it) or already dead while we waited.
      if (r.stopped || r.ffmpeg !== proc || !this.isLive(rec)) return;
      await r.consumer.resume();
      // Picture only: ask for a keyframe now so the capture opens on a
      // decodable frame instead of black until the encoder's next one.
      if (r.kind === "video") {
        await r.consumer.requestKeyFrame?.().catch(() => {});
      }
      r.startedAt = deps.now();
      this.persist(rec);
      deps.log(
        r.segment > 1
          ? `recording producer ${r.producerId} (peer ${r.peerId}) again, segment ${r.segment}`
          : `recording producer ${r.producerId} (peer ${r.peerId}) on port ${r.port}`,
      );
    } catch (err) {
      // Leave the recorder registered (removeProducer/finalize still tear it
      // down); the producer's next resume gets another try.
      if (ffmpeg && r.ffmpeg === ffmpeg) {
        r.ffmpeg = undefined;
        try {
          ffmpeg.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }
      deps.log(`failed to start capture of producer ${r.producerId}: ${String(err)}`);
    } finally {
      r.launching = false;
    }
  }

  // A capture exited. Expected after stopRecorder. Otherwise it ended on its
  // own while the producer is still in the recording, almost always ffmpeg's
  // no-packet timeout (the producer paused before sending anything, or went
  // quiet without the RTCP that normally keeps a paused capture alive). Keep
  // whatever it captured, and capture again as soon as the producer is live.
  private onCaptureExit(rec: RoomRecording, r: ProducerRecorder, proc: SpawnedProcess): void {
    const { deps } = this;
    if (r.ffmpeg !== proc) return;
    r.ffmpeg = undefined;
    if (r.stopped || !this.isLive(rec)) return;

    if (deps.fileSize(r.filePath) >= MIN_CAPTURE_BYTES) {
      // It recorded something: file that away as a finished segment and write
      // the rest to a fresh file, so the relaunch can't overwrite it.
      rec.captures.push(captureOf(r));
      r.segment += 1;
      r.filePath = path.join(rec.dir, `${r.base}-${r.segment}.${captureExtension(r.kind)}`);
      this.persist(rec);
    }

    if (r.consumer.producerPaused) {
      deps.log(
        `capture of producer ${r.producerId} (peer ${r.peerId}) ended while it is paused; ` +
          `restarting when it resumes`,
      );
      return;
    }
    const livedMs = deps.now() - r.launchedAt;
    if (livedMs < MIN_RESTART_LIFETIME_MS) {
      deps.log(
        `capture of producer ${r.producerId} (peer ${r.peerId}) failed after ${livedMs} ms; ` +
          `retrying when it next resumes`,
      );
      return;
    }
    deps.log(`capture of producer ${r.producerId} (peer ${r.peerId}) ended early; restarting`);
    void this.launchCapture(rec, r);
  }

  private stopRecorder(recorder: ProducerRecorder): void {
    recorder.stopped = true;
    try {
      // SIGINT lets ffmpeg finalize the Ogg trailer cleanly.
      recorder.ffmpeg?.kill("SIGINT");
    } catch {
      /* ignore */
    }
    try {
      recorder.consumer.close();
    } catch {
      /* ignore */
    }
    try {
      recorder.transport.close();
    } catch {
      /* ignore */
    }
    this.deps.ports.release(recorder.port);
  }
}
