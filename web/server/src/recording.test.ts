import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { RtpParameters, RtpCapabilities } from "mediasoup/types";
import {
  RecordingManager,
  isVideoTrack,
  type PaddedEntry,
  type PaddedTrack,
  type RecordingDeps,
  type SpawnedProcess,
  type RecordingRouter,
  type RtpPlainTransport,
  type RtpConsumer,
} from "./recording.js";
import { PortAllocator } from "./recording-util.js";
import { hashPassword, type RecordingManifest } from "./recording-archive.js";

// The room's recording password, hashed once for the whole file (scrypt is slow).
const PW = await hashPassword("open sesame");
const OTHER_PW = await hashPassword("another group");

// --- Fakes ----------------------------------------------------------------

class FakeProcess extends EventEmitter implements SpawnedProcess {
  pid = Math.floor(1); // constant; randomness not allowed in some harnesses
  stdout = new EventEmitter() as unknown as NodeJS.ReadableStream;
  stderr = new EventEmitter() as unknown as NodeJS.ReadableStream;
  killed = false;
  lastSignal: NodeJS.Signals | number | undefined;
  command: string;
  args: string[];
  constructor(command: string, args: string[]) {
    super();
    this.command = command;
    this.args = args;
  }
  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.lastSignal = signal;
    return true;
  }
}

const RTP: RtpParameters = {
  codecs: [
    {
      mimeType: "audio/opus",
      payloadType: 100,
      clockRate: 48000,
      channels: 2,
      parameters: { minptime: 10 },
      rtcpFeedback: [],
    },
  ],
  encodings: [{ ssrc: 111 }],
  headerExtensions: [],
  rtcp: {},
} as unknown as RtpParameters;

// VIDEO ROOMS ONLY: what mediasoup hands back when the consumed producer is a
// camera/screen track.
const VIDEO_RTP: RtpParameters = {
  codecs: [
    {
      mimeType: "video/VP8",
      payloadType: 96,
      clockRate: 90000,
      parameters: {},
      rtcpFeedback: [],
    },
  ],
  encodings: [{ ssrc: 222 }],
  headerExtensions: [],
  rtcp: {},
} as unknown as RtpParameters;

class FakeConsumer implements RtpConsumer {
  kind: string;
  rtpParameters: RtpParameters;
  closed = false;
  resumed = false;
  keyFramesRequested = 0;
  private readonly resumeListeners: Array<() => void> = [];
  constructor(
    public id: string,
    isVideo = false,
    // the producer was already paused (its peer muted) when this was consumed
    public producerPaused = false,
  ) {
    this.kind = isVideo ? "video" : "audio";
    this.rtpParameters = isVideo ? VIDEO_RTP : RTP;
  }
  on(_event: "producerresume", listener: () => void) {
    this.resumeListeners.push(listener);
  }
  // What mediasoup does when the peer mutes / unmutes.
  producerPause() {
    this.producerPaused = true;
  }
  producerResume() {
    this.producerPaused = false;
    for (const l of this.resumeListeners) l();
  }
  async resume() {
    this.resumed = true;
  }
  async requestKeyFrame() {
    this.keyFramesRequested++;
  }
  close() {
    this.closed = true;
  }
}

class FakeTransport implements RtpPlainTransport {
  closed = false;
  connected?: { ip: string; port: number };
  consumer?: FakeConsumer;
  constructor(
    public id: string,
    private readonly videoProducers: Set<string> = new Set(),
    private readonly pausedProducers: Set<string> = new Set(),
  ) {}
  async connect(params: { ip: string; port: number }) {
    this.connected = params;
  }
  async consume(params: { producerId: string }) {
    this.consumer = new FakeConsumer(
      `consumer-${params.producerId}`,
      this.videoProducers.has(params.producerId),
      this.pausedProducers.has(params.producerId),
    );
    return this.consumer;
  }
  close() {
    this.closed = true;
  }
}

class FakeRouter implements RecordingRouter {
  rtpCapabilities = { codecs: [], headerExtensions: [] } as unknown as RtpCapabilities;
  transports: FakeTransport[] = [];
  // producer ids the room considers picture (video rooms only)
  videoProducers = new Set<string>();
  // producer ids whose peer is muted at the moment they're consumed
  pausedProducers = new Set<string>();
  async createPlainTransport() {
    const t = new FakeTransport(
      `transport-${this.transports.length}`,
      this.videoProducers,
      this.pausedProducers,
    );
    this.transports.push(t);
    return t;
  }
}

interface Harness {
  manager: RecordingManager;
  router: FakeRouter;
  spawned: FakeProcess[];
  mkdirCalls: string[];
  rmCalls: string[];
  writes: { file: string; data: string }[];
  // In-memory "disk" for manifests (path -> contents), and per-file mtimes.
  files: Map<string, string>;
  mtimes: Map<string, number>;
  ports: PortAllocator;
  clock: { t: number };
  timers: Array<{ fn: () => void; ms: number }>;
  missingFiles: Set<string>;
  // capture ports another process is holding (portFree says no)
  heldPorts: Set<number>;
  // capture files that exist but hold only an Opus header (a silent/muted
  // producer that received no RTP): a tiny ~158-byte file, below MIN_CAPTURE_BYTES.
  headerOnlyFiles: Set<string>;
}

function makeHarness(): Harness {
  const spawned: FakeProcess[] = [];
  const mkdirCalls: string[] = [];
  const rmCalls: string[] = [];
  const writes: { file: string; data: string }[] = [];
  const files = new Map<string, string>();
  const mtimes = new Map<string, number>();
  const router = new FakeRouter();
  const ports = new PortAllocator(50000, 50020, 2);
  const clock = { t: 1000 };
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const missingFiles = new Set<string>();
  const headerOnlyFiles = new Set<string>();
  const heldPorts = new Set<number>();

  const deps: Partial<RecordingDeps> = {
    spawn: (command, args) => {
      const p = new FakeProcess(command, args);
      spawned.push(p);
      return p;
    },
    now: () => clock.t,
    mkdir: async (dir) => {
      mkdirCalls.push(dir);
    },
    writeFile: async (file, data) => {
      writes.push({ file, data });
      files.set(file, data);
    },
    rm: async (dir) => {
      rmCalls.push(dir);
      for (const f of [...files.keys()]) if (f.startsWith(`${dir}/`)) files.delete(f);
    },
    rename: async (from, to) => {
      const data = files.get(from);
      if (data === undefined) throw new Error(`ENOENT ${from}`);
      files.delete(from);
      files.set(to, data);
    },
    readFile: async (file) => {
      const data = files.get(file);
      if (data === undefined) throw new Error(`ENOENT ${file}`);
      return data;
    },
    listDir: async (dir) => [
      ...new Set(
        [...files.keys()]
          .filter((f) => f.startsWith(`${dir}/`))
          .map((f) => f.slice(dir.length + 1).split("/")[0]),
      ),
    ],
    fileMtime: (file) => mtimes.get(file) ?? 0,
    // pretend capture files exist with real audio (well above MIN_CAPTURE_BYTES)
    // unless explicitly marked missing (0 bytes) or header-only (a silent
    // producer's ~158-byte Ogg, which must be skipped so it can't break the mix)
    fileSize: (file) => (missingFiles.has(file) ? 0 : headerOnlyFiles.has(file) ? 158 : 100_000),
    sleep: async () => {},
    setTimer: (fn, ms) => {
      const entry = { fn, ms };
      timers.push(entry);
      return entry;
    },
    clearTimer: (handle) => {
      const i = timers.indexOf(handle as { fn: () => void; ms: number });
      if (i >= 0) timers.splice(i, 1);
    },
    rootDir: "/data/rec",
    ports,
    portFree: async (port) => !heldPorts.has(port),
    ffmpegPath: "ffmpeg",
    rtpListenIp: "127.0.0.1",
    resumeDelayMs: 0,
    retentionMs: 60000,
    sweepIntervalMs: 5000,
    log: () => {},
  };

  return {
    manager: new RecordingManager(deps),
    router,
    spawned,
    mkdirCalls,
    rmCalls,
    writes,
    files,
    mtimes,
    ports,
    clock,
    timers,
    missingFiles,
    headerOnlyFiles,
    heldPorts,
  };
}

const PRODUCERS = [
  { producerId: "p1", peerId: "alice" },
  { producerId: "p2", peerId: "bob" },
];

// Every fixture in this file records AUDIO producers, so the per-track entries
// must all come out in the plain Ogg shape — narrowing here also asserts that
// an audio room never grows a video entry.
function audioTracks(entries: PaddedEntry[]): PaddedTrack[] {
  const audio = entries.filter((e): e is PaddedTrack => !isVideoTrack(e));
  assert.equal(audio.length, entries.length, "an audio recording produced a video entry");
  return audio;
}

describe("RecordingManager.start", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it("creates a working dir and one capture per producer", async () => {
    const rec = await h.manager.start("room1", h.router, PRODUCERS, PW);

    assert.equal(h.mkdirCalls.length, 1);
    assert.equal(h.mkdirCalls[0], rec.dir);
    assert.ok(rec.dir.startsWith("/data/rec/"));

    assert.equal(rec.recorders.size, 2);
    assert.equal(h.spawned.length, 2);
    assert.equal(h.router.transports.length, 2);

    // SDP written per producer, and each ffmpeg captures to an .ogg
    const sdps = h.writes.filter((w) => w.file.endsWith(".sdp"));
    assert.equal(sdps.length, 2);
    assert.ok(sdps.every((w) => w.data.includes("a=rtpmap:100 opus/48000/2")));
    assert.ok(h.spawned.every((p) => p.args.some((a) => a.endsWith(".ogg"))));

    // each consumer was created paused then resumed
    for (const t of h.router.transports) {
      assert.equal(t.consumer?.resumed, true);
      assert.ok(t.connected);
    }
    assert.equal(h.ports.size, 2);
    assert.equal(h.manager.isRecording("room1"), true);
  });

  it("is idempotent — a second start returns the same recording", async () => {
    const rec1 = await h.manager.start("room1", h.router, PRODUCERS, PW);
    const rec2 = await h.manager.start("room1", h.router, PRODUCERS, PW);
    assert.equal(rec1, rec2);
    assert.equal(h.spawned.length, 2);
  });

  it("starts with no producers (e.g. recording forces a P2P→SFU switch first)", async () => {
    const rec = await h.manager.start("room1", h.router, [], PW);
    assert.equal(rec.recorders.size, 0);
    assert.equal(h.spawned.length, 0);
    assert.equal(h.manager.isRecording("room1"), true);
  });
});

describe("RecordingManager — capture ports held by another process", () => {
  it("skips a port a leftover capture still holds (e.g. after a restart)", async () => {
    const h = makeHarness();
    h.heldPorts.add(50000); // a previous server's ffmpeg is still draining
    await h.manager.start("room1", h.router, [PRODUCERS[0]], PW);
    assert.deepEqual(h.router.transports[0].connected, { ip: "127.0.0.1", port: 50002 });
    assert.ok(h.spawned[0].args.join(" ").includes(".sdp"));
    assert.equal(h.ports.size, 1, "the held port was handed back, not leaked");
  });

  it("gives up on that producer (and leaks nothing) when every port is held", async () => {
    const h = makeHarness();
    for (let p = 50000; p <= 50020; p += 2) h.heldPorts.add(p);
    await h.manager.start("room1", h.router, [PRODUCERS[0]], PW);
    assert.equal(h.spawned.length, 0);
    assert.equal(h.router.transports.length, 0);
    assert.equal(h.ports.size, 0);
  });
});

describe("RecordingManager.addProducer / removeProducer", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it("adds a capture for a producer that comes online mid-recording", async () => {
    await h.manager.start("room1", h.router, [], PW);
    h.clock.t = 4000; // 3s into the recording
    await h.manager.addProducer("room1", { producerId: "p9", peerId: "carol" });

    const rec = h.manager.getRecording("room1")!;
    assert.equal(rec.recorders.size, 1);
    assert.equal(h.spawned.length, 1);

    const inputs = h.manager.getMixInputs("room1");
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].delayMs, 3000); // started 3s after recording began
  });

  it("does not double-record the same producer", async () => {
    await h.manager.start("room1", h.router, [], PW);
    await h.manager.addProducer("room1", { producerId: "p9", peerId: "carol" });
    await h.manager.addProducer("room1", { producerId: "p9", peerId: "carol" });
    assert.equal(h.spawned.length, 1);
  });

  it("is a no-op when the room is not being recorded", async () => {
    await h.manager.addProducer("ghost", { producerId: "p1", peerId: "x" });
    assert.equal(h.spawned.length, 0);
    assert.equal(h.manager.isRecording("ghost"), false);
  });

  it("stops a producer's capture and releases its port, keeping the file", async () => {
    await h.manager.start("room1", h.router, PRODUCERS, PW);
    assert.equal(h.ports.size, 2);
    await h.manager.removeProducer("room1", "p1");

    const rec = h.manager.getRecording("room1")!;
    assert.equal(rec.recorders.size, 1);
    assert.equal(h.ports.size, 1);
    // the capture for p1 was SIGINT'd (clean Ogg finalize)
    const p1Proc = h.spawned.find((p) => p.args.some((a) => a.includes("alice__p1")))!;
    assert.equal(p1Proc.killed, true);
    assert.equal(p1Proc.lastSignal, "SIGINT");
  });

  it("keeps a left producer's track in the mix and per-track inputs", async () => {
    await h.manager.start("room1", h.router, PRODUCERS, PW);
    await h.manager.removeProducer("room1", "p1"); // alice leaves mid-recording

    // alice's already-captured audio is still part of the recording, even
    // though her producer is gone (captures, not dropped).
    const mixInputs = h.manager.getMixInputs("room1");
    assert.equal(mixInputs.length, 2);
    assert.ok(mixInputs.some((i) => i.path.includes("alice__p1")));
    assert.ok(mixInputs.some((i) => i.path.includes("bob__p2")));

    const tracks = h.manager.getTrackFiles("room1");
    assert.equal(tracks.length, 2);
    assert.ok(tracks.some((t) => t.path.includes("alice__p1")));
  });
});

describe("RecordingManager — muted producers and captures that end on their own", () => {
  // ffmpeg's RTP input exits for good after ~20 s without a single packet. A
  // producer paused (muted) when recording starts sends none, so its capture
  // used to die before they ever unmuted, and that person was missing from the
  // whole recording (seen in production: a 67 min, two-person call that came
  // back with one voice).
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  const settle = () => new Promise((r) => setImmediate(r));
  const consumerOf = (producerId: string) =>
    h.router.transports.find((t) => t.consumer?.id === `consumer-${producerId}`)!.consumer!;
  const captureOf = (who: string) => h.spawned.filter((p) => p.args.some((a) => a.includes(who)));

  it("waits for a producer muted at the start, then captures it from when it unmutes", async () => {
    h.router.pausedProducers.add("p2");
    await h.manager.start("room1", h.router, PRODUCERS, PW);

    // alice is captured; bob's transport/port are ready but no ffmpeg runs yet
    assert.equal(h.spawned.length, 1);
    assert.equal(captureOf("bob__p2").length, 0);
    assert.equal(consumerOf("p2").resumed, false);
    assert.equal(h.ports.size, 2);

    h.clock.t = 61_000; // bob unmutes a minute in
    consumerOf("p2").producerResume();
    await settle();

    assert.equal(captureOf("bob__p2").length, 1);
    assert.equal(consumerOf("p2").resumed, true);
    const bob = h.manager.getMixInputs("room1").find((i) => i.path.includes("bob__p2"))!;
    assert.equal(bob.delayMs, 60_000); // lines up with when his audio actually starts
  });

  it("an ordinary unmute mid-recording doesn't start a second capture", async () => {
    await h.manager.start("room1", h.router, PRODUCERS, PW);
    consumerOf("p2").producerPause();
    consumerOf("p2").producerResume();
    await settle();
    assert.equal(h.spawned.length, 2);
  });

  it("tears down a producer that stayed muted throughout, and never starts it late", async () => {
    h.router.pausedProducers.add("p2");
    await h.manager.start("room1", h.router, PRODUCERS, PW);
    await h.manager.finalize("room1");

    const bobTransport = h.router.transports.find((t) => t.consumer?.id === "consumer-p2")!;
    assert.equal(bobTransport.closed, true);
    assert.equal(bobTransport.consumer!.closed, true);
    assert.equal(h.ports.size, 0);

    consumerOf("p2").producerResume(); // a straggling event after the stop
    await settle();
    assert.equal(captureOf("bob__p2").length, 0);
  });

  it("restarts a capture that timed out before receiving anything, in the same file", async () => {
    await h.manager.start("room1", h.router, PRODUCERS, PW);
    const [first] = captureOf("bob__p2");
    const file = first.args[first.args.length - 1];
    h.headerOnlyFiles.add(file); // never got a packet

    h.clock.t += 20_000;
    first.emit("exit", 0, null);
    await settle();

    const bob = captureOf("bob__p2");
    assert.equal(bob.length, 2);
    assert.equal(bob[1].args[bob[1].args.length - 1], file);
    assert.equal(h.manager.getRecording("room1")!.captures.length, 0);
  });

  it("keeps what an ended capture recorded and continues in a new segment", async () => {
    await h.manager.start("room1", h.router, PRODUCERS, PW);
    const [first] = captureOf("bob__p2");

    h.clock.t = 31_000;
    first.emit("exit", 0, null); // it had captured audio (the harness default)
    await settle();

    const bob = captureOf("bob__p2");
    assert.equal(bob.length, 2);
    assert.ok(bob[1].args[bob[1].args.length - 1].endsWith("bob__p2-2.ogg"));
    const inputs = h.manager
      .getMixInputs("room1")
      .filter((i) => i.path.includes("bob__p2"))
      .map((i) => i.delayMs);
    assert.deepEqual(inputs, [0, 30_000]); // both segments, each at its own time
  });

  it("waits for the resume when a capture ends while its producer is muted", async () => {
    await h.manager.start("room1", h.router, PRODUCERS, PW);
    const [first] = captureOf("bob__p2");
    consumerOf("p2").producerPause();

    h.clock.t += 20_000;
    first.emit("exit", 0, null);
    await settle();
    assert.equal(captureOf("bob__p2").length, 1);

    consumerOf("p2").producerResume();
    await settle();
    assert.equal(captureOf("bob__p2").length, 2);
  });

  it("doesn't respawn a capture that fails straight away, only on the next resume", async () => {
    await h.manager.start("room1", h.router, PRODUCERS, PW);
    const [first] = captureOf("bob__p2");
    h.headerOnlyFiles.add(first.args[first.args.length - 1]);

    first.emit("exit", 1, null); // died at once: not a timeout, a failure
    await settle();
    assert.equal(captureOf("bob__p2").length, 1);

    consumerOf("p2").producerPause();
    consumerOf("p2").producerResume();
    await settle();
    assert.equal(captureOf("bob__p2").length, 2);
  });

  it("never restarts a capture that removeProducer or finalize stopped", async () => {
    await h.manager.start("room1", h.router, PRODUCERS, PW);
    const [alice] = captureOf("alice__p1");
    const [bob] = captureOf("bob__p2");

    await h.manager.removeProducer("room1", "p2");
    h.clock.t += 20_000;
    bob.emit("exit", 255, null);
    await h.manager.finalize("room1");
    alice.emit("exit", 255, null);
    await settle();

    assert.equal(h.spawned.length, 2);
  });
});

describe("RecordingManager.getTrackFiles / tracksByRecordingId", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it("lists one friendly, ordered file per captured track", async () => {
    h.clock.t = 1000;
    const rec = await h.manager.start(
      "room1",
      h.router,
      [{ producerId: "p1", peerId: "sock-alice", label: "Alice" }],
      PW,
    );
    h.clock.t = 5000;
    await h.manager.addProducer("room1", {
      producerId: "p2",
      peerId: "sock-bob",
      label: "Bob",
      source: "share",
    });

    const tracks = h.manager.getTrackFiles("room1");
    assert.deepEqual(
      tracks.map((t) => t.name),
      ["01-Alice.ogg", "02-Bob-share.ogg"],
    );
    // names map onto the right on-disk files
    assert.ok(tracks[0].path.startsWith(rec.dir));
    assert.ok(tracks[0].path.includes("sock-alice__p1"));
    assert.ok(tracks[1].path.includes("sock-bob__p2"));
  });

  it("falls back to the peer id when no display name is known", async () => {
    await h.manager.start("room1", h.router, [{ producerId: "p1", peerId: "alice" }], PW);
    const tracks = h.manager.getTrackFiles("room1");
    assert.deepEqual(
      tracks.map((t) => t.name),
      ["01-alice.ogg"],
    );
  });

  it("skips tracks whose capture file is missing/empty", async () => {
    const rec = await h.manager.start("room1", h.router, PRODUCERS, PW);
    h.missingFiles.add(`${rec.dir}/bob__p2.ogg`);
    const tracks = h.manager.getTrackFiles("room1");
    assert.equal(tracks.length, 1);
    assert.ok(tracks[0].path.includes("alice__p1"));
  });

  it("skips header-only captures (a muted producer that received no RTP)", async () => {
    const rec = await h.manager.start("room1", h.router, PRODUCERS, PW);
    // bob stayed muted: his capture file is just an Opus header, no audio
    h.headerOnlyFiles.add(`${rec.dir}/bob__p2.ogg`);
    const tracks = h.manager.getTrackFiles("room1");
    assert.equal(tracks.length, 1);
    assert.ok(tracks[0].path.includes("alice__p1"));
  });

  it("resolves an active or finished recording by its id", async () => {
    const rec = await h.manager.start("room1", h.router, PRODUCERS, PW);
    assert.equal(h.manager.tracksByRecordingId(rec.id)?.length, 2);
    await h.manager.finalize("room1");
    assert.equal(h.manager.tracksByRecordingId(rec.id)?.length, 2);
    assert.equal(h.manager.tracksByRecordingId("nope"), null);
  });
});

describe("RecordingManager.getPaddedTracks / spawnPaddedTrack", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it("carries each track's start offset and a shared total span", async () => {
    h.clock.t = 1000; // recording starts at t=1000
    await h.manager.start(
      "room1",
      h.router,
      [{ producerId: "p1", peerId: "alice", label: "Alice" }],
      PW,
    );
    h.clock.t = 6000; // a late joiner, 5s in
    await h.manager.addProducer("room1", { producerId: "p2", peerId: "bob", label: "Bob" });

    h.clock.t = 11000; // downloading 10s into a still-running recording
    const tracks = audioTracks(h.manager.getPaddedTracks("room1"));
    assert.equal(tracks.length, 2);
    // delay = offset from the recording start; total = full span so far (now)
    assert.deepEqual(
      tracks.map((t) => [t.delayMs, t.totalMs]),
      [
        [0, 10000],
        [5000, 10000],
      ],
    );
  });

  it("freezes the total span to the finish time once stopped", async () => {
    h.clock.t = 1000;
    await h.manager.start("room1", h.router, [{ producerId: "p1", peerId: "alice" }], PW);
    h.clock.t = 30000;
    await h.manager.finalize("room1"); // stopped 29s in
    h.clock.t = 999999; // long after — must not grow the span
    const tracks = audioTracks(h.manager.getPaddedTracks("room1"));
    assert.equal(tracks[0].totalMs, 29000);
  });

  it("skips header-only/missing captures like the raw track list", async () => {
    const rec = await h.manager.start("room1", h.router, PRODUCERS, PW);
    h.headerOnlyFiles.add(`${rec.dir}/bob__p2.ogg`);
    const tracks = audioTracks(h.manager.getPaddedTracks("room1"));
    assert.equal(tracks.length, 1);
    assert.ok(tracks[0].path.includes("alice__p1"));
  });

  it("resolves by recording id, and spawns a padding ffmpeg per track", async () => {
    h.clock.t = 1000;
    const rec = await h.manager.start(
      "room1",
      h.router,
      [{ producerId: "p1", peerId: "alice" }],
      PW,
    );
    h.clock.t = 4000;
    await h.manager.addProducer("room1", { producerId: "p2", peerId: "bob" });
    h.clock.t = 9000;

    const tracks = h.manager.paddedTracksByRecordingId(rec.id);
    assert.ok(tracks && tracks.length === 2);
    assert.equal(h.manager.paddedTracksByRecordingId("nope"), null);

    const spawnedBefore = h.spawned.length;
    h.manager.spawnPaddedTrack(tracks[1]); // bob, 3s offset, 8s span
    assert.equal(h.spawned.length, spawnedBefore + 1);
    const proc = h.spawned[h.spawned.length - 1];
    assert.ok(proc.args.includes("libopus"));
    assert.ok(proc.args[proc.args.indexOf("-af") + 1].includes("adelay=3000:all=1"));
    assert.equal(proc.args[proc.args.indexOf("-t") + 1], "8.000");
  });
});

describe("RecordingManager.mix", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it("spawns a mixing ffmpeg over the current files without stopping captures", async () => {
    await h.manager.start("room1", h.router, PRODUCERS, PW);
    const captureCount = h.spawned.length;

    const proc = h.manager.mix("room1") as FakeProcess;
    assert.ok(proc);
    // a new ffmpeg was spawned for the mix
    assert.equal(h.spawned.length, captureCount + 1);
    assert.deepEqual(proc.args.slice(-2), ["ogg", "pipe:1"]);
    // captures are untouched (still alive)
    const captures = h.spawned.slice(0, captureCount);
    assert.ok(captures.every((p) => !p.killed));
  });

  it("returns null when nothing has been captured yet", async () => {
    await h.manager.start("room1", h.router, [], PW);
    assert.equal(h.manager.mix("room1"), null);
  });

  it("skips inputs whose capture file is missing/empty (one bad recorder doesn't kill the mix)", async () => {
    const rec = await h.manager.start("room1", h.router, PRODUCERS, PW);
    // simulate bob's capture having failed to produce a file
    const bobFile = `${rec.dir}/bob__p2.ogg`;
    h.missingFiles.add(bobFile);
    const before = h.spawned.length;
    const proc = h.manager.mix("room1") as FakeProcess;
    assert.ok(proc, "should still mix the good stream");
    assert.equal(h.spawned.length, before + 1);
    // only alice's file is fed to the mix
    const inputArgs = proc.args.filter((_, i) => proc.args[i - 1] === "-i");
    assert.ok(inputArgs.some((p) => p.includes("alice__p1")));
    assert.ok(!inputArgs.some((p) => p.includes("bob__p2")));
  });

  it("skips header-only captures so a muted producer can't break the whole mix", async () => {
    // Regression: a silent/muted producer leaves a tiny header-only Ogg. ffmpeg
    // can't open it and aborts the entire mix (exit 187), so the download came
    // back empty whenever anyone in the room was muted.
    const rec = await h.manager.start("room1", h.router, PRODUCERS, PW);
    h.headerOnlyFiles.add(`${rec.dir}/bob__p2.ogg`);
    const before = h.spawned.length;
    const proc = h.manager.mix("room1") as FakeProcess;
    assert.ok(proc, "should still mix alice's real audio");
    assert.equal(h.spawned.length, before + 1);
    const inputArgs = proc.args.filter((_, i) => proc.args[i - 1] === "-i");
    assert.ok(inputArgs.some((p) => p.includes("alice__p1")));
    assert.ok(!inputArgs.some((p) => p.includes("bob__p2")), "header-only file is excluded");
  });

  it("returns null when every capture is header-only (all producers silent)", async () => {
    const rec = await h.manager.start("room1", h.router, PRODUCERS, PW);
    h.headerOnlyFiles.add(`${rec.dir}/alice__p1.ogg`);
    h.headerOnlyFiles.add(`${rec.dir}/bob__p2.ogg`);
    assert.equal(h.manager.mix("room1"), null);
  });

  it("can mix a finished recording after stop, by recording id", async () => {
    const rec = await h.manager.start("room1", h.router, PRODUCERS, PW);
    await h.manager.finalize("room1");
    const mix = h.manager.mixByRecordingId(rec.id);
    assert.ok(mix, "finished recording is still downloadable");
    assert.equal(mix.container, "ogg");
    const proc = mix.proc as FakeProcess;
    assert.deepEqual(proc.args.slice(-2), ["ogg", "pipe:1"]);
  });
});

describe("RecordingManager.finalize", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it("stops captures but keeps the recording downloadable (no rm, files retained)", async () => {
    const rec = await h.manager.start("room1", h.router, PRODUCERS, PW);
    const captures = h.spawned.slice();
    await h.manager.finalize("room1");

    // captures finalized (SIGINT), ports released, transports closed
    assert.ok(captures.every((p) => p.killed && p.lastSignal === "SIGINT"));
    assert.equal(h.ports.size, 0);
    assert.ok(h.router.transports.every((t) => t.closed));
    // but NOT discarded: no rm, still resolvable, mix still works
    assert.deepEqual(h.rmCalls, []);
    assert.equal(h.manager.getRecording("room1")?.id, rec.id);
    assert.ok(h.manager.mix("room1"));
    // no longer "recording" — so the room can fall back to P2P
    assert.equal(h.manager.isRecording("room1"), false);
  });

  it("starting a new recording KEEPS the previous finished one (same password opens both)", async () => {
    const rec1 = await h.manager.start("room1", h.router, PRODUCERS, PW);
    await h.manager.finalize("room1");

    h.clock.t += 1000;
    const rec2 = await h.manager.start("room1", h.router, [], PW);
    assert.notEqual(rec1.id, rec2.id);
    assert.deepEqual(h.rmCalls, []);
    assert.equal(h.manager.getRecording("room1")?.id, rec2.id);
    assert.equal(h.manager.getById(rec1.id)?.status, "finished");
    assert.equal(h.manager.isRecording("room1"), true);
    const found = await h.manager.findByPassword("room1", "open sesame");
    assert.deepEqual(
      found?.map((r) => r.id),
      [rec2.id, rec1.id],
    );
  });

  it("does not re-capture a producer that leaves after finalize (files preserved)", async () => {
    const rec = await h.manager.start("room1", h.router, PRODUCERS, PW);
    await h.manager.finalize("room1");
    await h.manager.removeProducer("room1", "p1"); // no-op while finished
    // both files still part of the recording
    assert.equal(h.manager.getRecording("room1")?.recorders.size, 2);
    assert.equal(rec.status, "finished");
  });
});

describe("RecordingManager.release (the room emptied)", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it("finishes a recording in progress and forgets the room, but keeps the recording", async () => {
    const rec = await h.manager.start("room1", h.router, PRODUCERS, PW);
    await h.manager.release("room1");

    assert.equal(h.manager.getRecording("room1"), undefined);
    assert.equal(h.manager.isRecording("room1"), false);
    assert.deepEqual(h.rmCalls, []);
    assert.equal(h.ports.size, 0);
    const kept = h.manager.getById(rec.id)!;
    assert.equal(kept.status, "finished");
    assert.equal(kept.finishedAt, h.clock.t);
    assert.ok(h.manager.mixByRecordingId(rec.id));
    assert.equal(h.manager.paddedTracksByRecordingId(rec.id)?.length, 2);
  });

  it("is a no-op for a room that never recorded", async () => {
    await h.manager.release("nope");
    assert.equal(h.rmCalls.length, 0);
  });
});

describe("RecordingManager.discard", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it("kills every capture, releases all ports, and removes the dir", async () => {
    const rec = await h.manager.start("room1", h.router, PRODUCERS, PW);
    await h.manager.discard(rec.id);

    assert.equal(h.manager.isRecording("room1"), false);
    assert.equal(h.manager.getRecording("room1"), undefined);
    assert.equal(h.manager.getById(rec.id), undefined);
    assert.ok(h.spawned.every((p) => p.killed));
    assert.equal(h.ports.size, 0);
    assert.deepEqual(h.rmCalls, [rec.dir]);
    assert.ok(h.router.transports.every((t) => t.closed));
    assert.ok(h.router.transports.every((t) => t.consumer?.closed));
  });

  it("is a no-op for an unknown id", async () => {
    await h.manager.discard("nope");
    assert.equal(h.rmCalls.length, 0);
  });

  it("finalizeAll (shutdown) finishes every room and deletes nothing", async () => {
    const a = await h.manager.start("room1", h.router, PRODUCERS, PW);
    const b = await h.manager.start("room2", h.router, [{ producerId: "p3", peerId: "dave" }], PW);
    await h.manager.finalizeAll();
    assert.equal(h.manager.isRecording("room1"), false);
    assert.equal(h.manager.isRecording("room2"), false);
    assert.equal(h.ports.size, 0);
    assert.deepEqual(h.rmCalls, []);
    for (const rec of [a, b]) {
      const m = manifestOf(h, rec.dir);
      assert.equal(m.finishedAt, h.clock.t, "the manifest records the finish");
    }
  });
});

function manifestOf(h: Harness, dir: string): RecordingManifest {
  const json = h.files.get(`${dir}/recording.json`);
  assert.ok(json, `no manifest in ${dir}`);
  return JSON.parse(json) as RecordingManifest;
}

// Lets the chained manifest writes settle.
async function settle(h: Harness) {
  await Promise.all([...["room1", "room2"]].map((r) => h.manager.getRecording(r)?.saving));
}

describe("RecordingManager — manifest on disk", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it("writes the manifest atomically with the room, password hash and every capture", async () => {
    const rec = await h.manager.start(
      "room1",
      h.router,
      [
        { producerId: "p1", peerId: "alice", label: "Alice", source: "voice" },
        { producerId: "p2", peerId: "bob", label: "Bob", source: "share" },
      ],
      PW,
    );
    await settle(h);
    const m = manifestOf(h, rec.dir);
    assert.equal(m.version, 1);
    assert.equal(m.id, rec.id);
    assert.equal(m.room, "room1");
    assert.equal(m.finishedAt, null);
    assert.deepEqual(m.password, PW);
    assert.deepEqual(
      m.captures.map((c) => [c.peerId, c.label, c.source, c.kind]),
      [
        ["alice", "Alice", "voice", "audio"],
        ["bob", "Bob", "share", "audio"],
      ],
    );
    // bare names only, inside the recording's own directory
    assert.ok(m.captures.every((c) => !c.file.includes("/") && c.file.endsWith(".ogg")));
    // written through a temp file, never left behind
    assert.ok(h.writes.some((w) => w.file === `${rec.dir}/recording.json.tmp`));
    assert.equal(h.files.has(`${rec.dir}/recording.json.tmp`), false);
    // the plain password never touches disk
    assert.ok(!h.files.get(`${rec.dir}/recording.json`)!.includes("open sesame"));
  });

  it("keeps a departed producer's capture and a rolled-over segment in the manifest", async () => {
    const rec = await h.manager.start("room1", h.router, PRODUCERS, PW);
    await h.manager.removeProducer("room1", "p1");
    // p2's capture dies on its own after recording something → new segment
    h.clock.t += 60_000;
    h.spawned[1].emit("exit", 0, null);
    await settle(h);
    const files = manifestOf(h, rec.dir).captures.map((c) => c.file);
    assert.equal(files.length, 3);
    assert.ok(files.some((f) => f.startsWith("alice__p1")));
    assert.ok(files.some((f) => /^bob__p2\.ogg$/.test(f)));
    assert.ok(files.some((f) => /^bob__p2-2\.ogg$/.test(f)));
  });
});

describe("RecordingManager.loadArchive (restart / crash recovery)", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  // A previous run's recording, as found on disk.
  function seed(id: string, overrides: Partial<RecordingManifest> = {}) {
    const manifest: RecordingManifest = {
      version: 1,
      id,
      room: "room1",
      startedAt: 1000,
      finishedAt: 5000,
      password: PW,
      captures: [
        { peerId: "alice", label: "Alice", kind: "audio", file: "a.ogg", startedAt: 1000 },
        { peerId: "bob", label: "Bob", kind: "audio", file: "b.ogg", startedAt: 2000 },
      ],
      ...overrides,
    };
    h.files.set(`/data/rec/${id}/recording.json`, JSON.stringify(manifest));
    return manifest;
  }
  const ID1 = "rec_11111111-1111-1111-1111-111111111111";
  const ID2 = "rec_22222222-2222-2222-2222-222222222222";

  it("loads finished recordings back, downloadable and retrievable by password", async () => {
    seed(ID1);
    await h.manager.loadArchive();
    const rec = h.manager.getById(ID1)!;
    assert.equal(rec.status, "finished");
    assert.equal(rec.router, null);
    assert.equal(h.manager.getRecording("room1"), undefined, "no live room owns it");
    const tracks = audioTracks(h.manager.paddedTracksByRecordingId(ID1)!);
    assert.deepEqual(
      tracks.map((t) => [t.path, t.delayMs, t.totalMs]),
      [
        ["/data/rec/" + ID1 + "/a.ogg", 0, 4000],
        ["/data/rec/" + ID1 + "/b.ogg", 1000, 4000],
      ],
    );
    assert.equal(h.manager.mixByRecordingId(ID1)?.container, "ogg");
    assert.equal((await h.manager.findByPassword("room1", "open sesame"))?.[0].id, ID1);
  });

  it("closes off a recording a crash cut short at its last write, and saves that", async () => {
    seed(ID1, { finishedAt: null });
    h.mtimes.set(`/data/rec/${ID1}/a.ogg`, 7000);
    h.mtimes.set(`/data/rec/${ID1}/b.ogg`, 9000);
    await h.manager.loadArchive();
    const rec = h.manager.getById(ID1)!;
    assert.equal(rec.status, "finished");
    assert.equal(rec.finishedAt, 9000);
    await rec.saving;
    assert.equal(manifestOf(h, rec.dir).finishedAt, 9000);
  });

  it("skips directories without a valid manifest, a mismatched id, or a path-escaping file", async () => {
    h.files.set("/data/rec/junk/recording.json", "{not json");
    h.files.set("/data/rec/empty/readme.txt", "x");
    seed(ID1, { id: ID2 }); // manifest id ≠ its directory
    h.files.set(
      `/data/rec/${ID2}/recording.json`,
      JSON.stringify({
        ...seed(ID2),
        captures: [{ peerId: "x", kind: "audio", file: "../../etc/passwd", startedAt: 1 }],
      }),
    );
    await h.manager.loadArchive();
    assert.equal(h.manager.getById(ID1), undefined);
    assert.equal(h.manager.getById(ID2), undefined);
  });

  it("deletes recordings already past retention, and keeps sweeping on a timer", async () => {
    seed(ID1, { finishedAt: 1000 });
    seed(ID2, { finishedAt: 50_000 });
    h.clock.t = 1000 + 60_000; // ID1 exactly at retention
    await h.manager.loadArchive();
    assert.equal(h.manager.getById(ID1), undefined);
    assert.ok(h.manager.getById(ID2));
    assert.ok(h.rmCalls.includes(`/data/rec/${ID1}`));
    assert.equal(h.timers.length, 1);
    assert.equal(h.timers[0].ms, 5000);

    h.clock.t = 50_000 + 60_000;
    h.timers.splice(0, 1)[0].fn(); // the sweep timer fires (and is spent)
    await new Promise((r) => setImmediate(r));
    assert.equal(h.manager.getById(ID2), undefined);
    assert.equal(h.timers.length, 1, "re-armed for the next sweep");
  });
});

describe("RecordingManager.sweepExpired", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it("never expires a recording in progress", async () => {
    const rec = await h.manager.start("room1", h.router, PRODUCERS, PW);
    h.clock.t += 10 * 60_000;
    await h.manager.sweepExpired();
    assert.ok(h.manager.getById(rec.id));
  });

  it("deletes a finished recording at retention and tells its still-live room", async () => {
    const rec = await h.manager.start("room1", h.router, PRODUCERS, PW);
    const expired: Array<{ room: string; id: string }> = [];
    h.manager.onExpire = (room, id) => expired.push({ room, id });
    await h.manager.finalize("room1");

    h.clock.t += 59_999;
    await h.manager.sweepExpired();
    assert.ok(h.manager.getById(rec.id), "kept until the retention period is over");

    h.clock.t += 1;
    await h.manager.sweepExpired();
    assert.equal(h.manager.getById(rec.id), undefined);
    assert.equal(h.manager.getRecording("room1"), undefined);
    assert.deepEqual(h.rmCalls, [rec.dir]);
    assert.deepEqual(expired, [{ room: "room1", id: rec.id }]);
  });

  it("does not notify for a recording whose room is gone (or moved on to a newer one)", async () => {
    const old = await h.manager.start("room1", h.router, PRODUCERS, PW);
    await h.manager.finalize("room1");
    await h.manager.start("room1", h.router, [], PW); // newer current recording
    const expired: string[] = [];
    h.manager.onExpire = (_room, id) => expired.push(id);
    h.clock.t += 60_000;
    await h.manager.sweepExpired();
    assert.equal(h.manager.getById(old.id), undefined);
    assert.deepEqual(expired, []);
    assert.equal(h.manager.isRecording("room1"), true);
  });
});

describe("RecordingManager.findByPassword / summarize", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it("returns nothing for a wrong password, an unknown room, or a too-similar room", async () => {
    await h.manager.start("room1", h.router, PRODUCERS, PW);
    assert.equal(await h.manager.findByPassword("room1", "open sesamE"), null);
    assert.equal(await h.manager.findByPassword("room1", ""), null);
    assert.equal(await h.manager.findByPassword("room2", "open sesame"), null);
    assert.equal(await h.manager.findByPassword("room", "open sesame"), null);
  });

  it("keeps two groups who reused one room name apart", async () => {
    const ours = await h.manager.start("room1", h.router, PRODUCERS, PW);
    await h.manager.release("room1");
    // The room emptied; another group opened a room with the same name later.
    h.clock.t += 1000;
    const theirs = await h.manager.start("room1", h.router, PRODUCERS, OTHER_PW);
    assert.deepEqual(
      (await h.manager.findByPassword("room1", "open sesame"))?.map((r) => r.id),
      [ours.id],
    );
    assert.deepEqual(
      (await h.manager.findByPassword("room1", "another group"))?.map((r) => r.id),
      [theirs.id],
    );
  });

  it("summarizes status, span, expiry and the downloadable tracks", async () => {
    const rec = await h.manager.start(
      "room1",
      h.router,
      [
        { producerId: "p1", peerId: "alice", label: "Alice" },
        { producerId: "p2", peerId: "bob", label: "Bob" },
      ],
      PW,
    );
    const live = h.manager.summarize(rec);
    assert.equal(live.status, "recording");
    assert.equal(live.finishedAt, null);
    assert.equal(live.expiresAt, null);
    h.clock.t += 30_000;
    await h.manager.finalize("room1");
    const done = h.manager.summarize(rec);
    assert.equal(done.status, "finished");
    assert.equal(done.durationMs, 30_000);
    assert.equal(done.expiresAt, done.finishedAt! + 60_000);
    assert.equal(done.hasAudio, true);
    assert.equal(done.hasVideo, false);
    assert.deepEqual(
      done.tracks.map((t) => [t.index, t.name, t.kind]),
      [
        [0, "01-Alice.ogg", "audio"],
        [1, "02-Bob.ogg", "audio"],
      ],
    );
  });

  it("reports no audio when every capture is header-only", async () => {
    const rec = await h.manager.start("room1", h.router, PRODUCERS, PW);
    for (const r of rec.recorders.values()) h.headerOnlyFiles.add(r.filePath);
    const s = h.manager.summarize(rec);
    assert.equal(s.hasAudio, false);
    assert.deepEqual(s.tracks, []);
  });
});

// --- Video rooms ----------------------------------------------------------
// A recording only ever captures picture in a video room. Every suite above
// records audio producers and asserts the Ogg behaviour is untouched; these
// cover what a video room adds on top.

describe("RecordingManager (video room) — capture", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
    h.router.videoProducers.add("cam1");
  });

  it("captures a camera to WebM from a video SDP, and asks for a keyframe", async () => {
    const rec = await h.manager.start(
      "room1",
      h.router,
      [
        { producerId: "v1", peerId: "alice", label: "Alice", source: "voice" },
        { producerId: "cam1", peerId: "alice", label: "Alice", source: "camera", kind: "video" },
      ],
      PW,
    );

    const camSdp = h.writes.find((w) => w.file.includes("cam1"))!;
    assert.ok(camSdp.data.includes("m=video"), camSdp.data);
    assert.ok(camSdp.data.includes("a=rtpmap:96 VP8/90000"));

    const camFfmpeg = h.spawned.find((p) => p.args.some((a) => a.endsWith("cam1.webm")))!;
    assert.ok(camFfmpeg, "a picture capture writes .webm");
    assert.ok(camFfmpeg.args.includes("-c:v"));

    // the voice capture is untouched — still a copied Ogg
    const voiceFfmpeg = h.spawned.find((p) => p.args.some((a) => a.endsWith("v1.ogg")))!;
    assert.ok(voiceFfmpeg.args.includes("-c:a"));

    // keyframe requested for the picture only, so the capture opens decodable
    const consumers = h.router.transports.map((t) => t.consumer!);
    const cam = consumers.find((c) => c.kind === "video")!;
    const voice = consumers.find((c) => c.kind === "audio")!;
    assert.equal(cam.keyFramesRequested, 1);
    assert.equal(voice.keyFramesRequested, 0);
    assert.equal(rec.status, "recording");
  });

  it("never feeds a picture capture to the Opus mixer inputs", async () => {
    await h.manager.start(
      "room1",
      h.router,
      [
        { producerId: "v1", peerId: "alice", source: "voice" },
        { producerId: "cam1", peerId: "alice", source: "camera", kind: "video" },
      ],
      PW,
    );
    const inputs = h.manager.getMixInputs("room1");
    assert.equal(inputs.length, 1);
    assert.ok(inputs[0].path.endsWith("v1.ogg"));
  });
});

describe("RecordingManager (video room) — per-track download", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
    h.router.videoProducers.add("cam1");
    h.router.videoProducers.add("scr1");
  });

  it("hands a peer one MP4 entry carrying their picture and their own voice", async () => {
    h.clock.t = 1000;
    const rec = await h.manager.start(
      "room1",
      h.router,
      [
        { producerId: "v1", peerId: "alice", label: "Alice", source: "voice" },
        { producerId: "v2", peerId: "bob", label: "Bob", source: "voice" },
      ],
      PW,
    );
    h.clock.t = 6000; // Alice turns her camera on 5s in
    await h.manager.addProducer("room1", {
      producerId: "cam1",
      peerId: "alice",
      label: "Alice",
      source: "camera",
      kind: "video",
    });
    h.clock.t = 21000; // downloading 20s in

    const tracks = h.manager.getPaddedTracks("room1");
    assert.deepEqual(
      tracks.map((t) => t.name),
      ["01-Alice.mp4", "02-Bob.ogg"],
    );

    const alice = tracks[0];
    assert.ok(isVideoTrack(alice));
    assert.equal(alice.totalMs, 20000);
    assert.ok(alice.video.path.startsWith(rec.dir));
    assert.ok(alice.video.path.endsWith("cam1.webm"));
    assert.equal(alice.video.delayMs, 5000); // black for the 5s before it came on
    assert.ok(alice.audio!.path.endsWith("v1.ogg"));
    assert.equal(alice.audio!.delayMs, 0); // her voice was there from the start

    // Bob, who never turned his camera on, is still a plain audio track
    assert.ok(!isVideoTrack(tracks[1]));
  });

  it("renders a video entry with libx264 + the peer's audio, aligned to the span", async () => {
    h.clock.t = 1000;
    await h.manager.start(
      "room1",
      h.router,
      [{ producerId: "v1", peerId: "alice", label: "Alice", source: "voice" }],
      PW,
    );
    h.clock.t = 5000;
    await h.manager.addProducer("room1", {
      producerId: "cam1",
      peerId: "alice",
      label: "Alice",
      source: "camera",
      kind: "video",
    });
    h.clock.t = 31000;

    const tracks = h.manager.getPaddedTracks("room1");
    const before = h.spawned.length;
    h.manager.spawnPaddedTrack(tracks[0]);
    assert.equal(h.spawned.length, before + 1);
    const proc = h.spawned[h.spawned.length - 1];
    assert.ok(proc.args.includes("libx264"));
    assert.ok(proc.args.includes("aac"));
    assert.equal(proc.args[proc.args.indexOf("-t") + 1], "30.000");
    const filter = proc.args[proc.args.indexOf("-filter_complex") + 1];
    assert.ok(filter.includes("tpad=start_duration=4.000"));
    assert.deepEqual(proc.args.slice(-2), ["mp4", "pipe:1"]);
  });

  it("pairs a screen share's picture with the share's audio, not the voice", async () => {
    await h.manager.start(
      "room1",
      h.router,
      [
        { producerId: "v1", peerId: "alice", label: "Alice", source: "voice" },
        { producerId: "sh1", peerId: "alice", label: "Alice", source: "share" },
        { producerId: "scr1", peerId: "alice", label: "Alice", source: "screen", kind: "video" },
      ],
      PW,
    );
    const tracks = h.manager.getPaddedTracks("room1");
    assert.deepEqual(
      tracks.map((t) => t.name),
      ["01-Alice.ogg", "02-Alice-screen.mp4"],
    );
    const screen = tracks[1];
    assert.ok(isVideoTrack(screen));
    assert.ok(screen.audio!.path.endsWith("sh1.ogg"));
  });

  it("falls back to a plain audio track when the picture captured nothing", async () => {
    const rec = await h.manager.start(
      "room1",
      h.router,
      [
        { producerId: "v1", peerId: "alice", label: "Alice", source: "voice" },
        { producerId: "cam1", peerId: "alice", label: "Alice", source: "camera", kind: "video" },
        { producerId: "scr1", peerId: "bob", label: "Bob", source: "screen", kind: "video" },
      ],
      PW,
    );
    // Alice's camera producer never sent a frame — a header-only WebM
    h.headerOnlyFiles.add(`${rec.dir}/alice__cam1.webm`);
    const tracks = h.manager.getPaddedTracks("room1");
    assert.deepEqual(
      tracks.map((t) => t.name),
      ["01-Alice.ogg", "02-Bob-screen.mp4"],
    );
    assert.ok(!isVideoTrack(tracks[0]), "a dead capture must not produce an unopenable MP4");
  });
});

describe("RecordingManager (video room) — whole-call download", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
    h.router.videoProducers.add("cam1");
    h.router.videoProducers.add("cam2");
  });

  it("mixes every picture into a grid with the room's audio on top", async () => {
    h.clock.t = 1000;
    const rec = await h.manager.start(
      "room1",
      h.router,
      [
        { producerId: "v1", peerId: "alice", source: "voice" },
        { producerId: "v2", peerId: "bob", source: "voice" },
        { producerId: "cam1", peerId: "alice", source: "camera", kind: "video" },
      ],
      PW,
    );
    h.clock.t = 4000;
    await h.manager.addProducer("room1", {
      producerId: "cam2",
      peerId: "bob",
      source: "camera",
      kind: "video",
    });
    h.clock.t = 11000;

    const mix = h.manager.mixByRecordingId(rec.id);
    assert.ok(mix);
    assert.equal(mix.container, "mp4");
    assert.equal(mix.contentType, "video/mp4");
    const proc = mix.proc as FakeProcess;
    const filter = proc.args[proc.args.indexOf("-filter_complex") + 1];
    // two cameras side by side, both voices mixed under them
    assert.ok(filter.includes("color=c=black:s=1280x360"));
    assert.ok(filter.includes("overlay=x=640:y=0"));
    assert.ok(filter.includes("amix=inputs=2:normalize=0[aout]"));
    // Bob's camera came on 3s in
    assert.ok(filter.includes("tpad=start_duration=3.000"));
    assert.equal(proc.args[proc.args.indexOf("-t") + 1], "10.000");
    assert.deepEqual(proc.args.slice(-2), ["mp4", "pipe:1"]);
  });

  it("stays Ogg when the video room's recording caught no picture", async () => {
    const rec = await h.manager.start(
      "room1",
      h.router,
      [{ producerId: "v1", peerId: "alice", source: "voice" }],
      PW,
    );
    const mix = h.manager.mixByRecordingId(rec.id);
    assert.ok(mix);
    assert.equal(mix.container, "ogg");
    assert.deepEqual((mix.proc as FakeProcess).args.slice(-2), ["ogg", "pipe:1"]);
  });

  it("still renders the grid when nobody's sound was captured", async () => {
    const rec = await h.manager.start(
      "room1",
      h.router,
      [{ producerId: "cam1", peerId: "alice", source: "camera", kind: "video" }],
      PW,
    );
    const mix = h.manager.mixByRecordingId(rec.id);
    assert.ok(mix);
    assert.equal(mix.container, "mp4");
    const filter = (mix.proc as FakeProcess).args[
      (mix.proc as FakeProcess).args.indexOf("-filter_complex") + 1
    ];
    assert.ok(filter.includes("anullsrc"));
  });
});
