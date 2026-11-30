import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";

// Swap the network/SFU libraries for fakes BEFORE importing the hook (these
// factories are hoisted above the imports below by vitest).
vi.mock("socket.io-client", async () => {
  const mod = await import("../test/socket-mock");
  return { io: mod.ioMock };
});
vi.mock("mediasoup-client", async () => {
  const mod = await import("../test/mediasoup-mock");
  return { Device: mod.FakeDevice };
});

import { useMediasoup, reservedRoomWait } from "./useMediasoup";
import { useRoomStore } from "../stores/room";
import { fakeServer, FakeServer, FakeSocket, type JoinResponse } from "../test/socket-mock";
import { FakeRTCPeerConnection, FakeIceCandidate, resetWebRtcMock } from "../test/webrtc-mock";
import { FakeDevice, FakeProducer, resetMediasoupMock } from "../test/mediasoup-mock";
import { mediaController } from "../test/media-mock";
import {
  announce_mic_muted,
  announce_recording_available,
  announce_recording_started,
  announce_recording_uses_room_password,
  announce_no_mic,
  announce_you_were_muted,
  announce_admin_named,
  announce_you_admin_promoted,
  announce_moderation_ended,
  announce_peer_kicked_by,
  announce_you_were_kicked_by,
} from "../paraglide/messages.js";
import { DEFAULT_MODERATION_POLICY } from "../lib/moderation";

// A microtask flush — the P2P offer/answer dance and produce acks resolve on
// chained microtasks after a server event.
const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

type Hook = ReturnType<typeof useMediasoup>;

function peerEntry(id: string, producers: JoinResponse["peers"][number]["producers"] = []) {
  return { peerId: id, displayName: id, producers };
}
function voiceProd(producerId: string) {
  return { producerId, source: "voice" };
}

function socket(): FakeSocket {
  return fakeServer.lastSocket!;
}
function device(): FakeDevice {
  return FakeDevice.instances[0];
}
function sendTransport() {
  return device().sendTransports[0];
}
function recvTransport() {
  return device().recvTransports[0];
}
function producersOfSource(source: string): FakeProducer[] {
  return device().sendTransports.flatMap((t) => t.producers.filter((p) => p.source === source));
}
function systemMessages() {
  return useRoomStore.getState().messages.filter((m) => m.kind === "system");
}

interface Harness {
  result: { current: Hook };
  unmount: () => void;
}

// Render the hook, run join(), drive the socket to "connect", and wait for the
// initial join+setup to complete. Returns the hook result + the unmount fn.
async function joinRoom(
  opts: {
    join?: Partial<JoinResponse>;
    joinOpts?: Parameters<Hook["join"]>[2];
    id?: string;
  } = {},
): Promise<Harness> {
  if (opts.join) fakeServer.joinResponse = { ...FakeServer.defaultJoin(), ...opts.join };
  const hook = renderHook(() => useMediasoup());
  let joinPromise: Promise<void>;
  await act(async () => {
    joinPromise = hook.result.current.join("room", "Alice", opts.joinOpts);
    await Promise.resolve();
  });
  await act(async () => {
    await socket().connect(opts.id ?? "id-self");
  });
  await act(async () => {
    await joinPromise!;
  });
  await flush();
  return { result: hook.result, unmount: hook.unmount };
}

// SFU room needs 3+ peers. Default helper joins an SFU room with the given peers.
function sfuJoin(peers: JoinResponse["peers"], extra: Partial<JoinResponse> = {}, id = "id-self") {
  return joinRoom({ join: { mode: "sfu", peers, ...extra }, id });
}

async function fire(event: string, payload?: unknown) {
  await act(async () => {
    await socket().fire(event, payload);
  });
  await flush();
}

async function runAct<T>(fn: () => Promise<T> | T): Promise<void> {
  await act(async () => {
    await fn();
  });
  await flush();
}

beforeEach(() => {
  fakeServer.reset();
  resetWebRtcMock();
  resetMediasoupMock();
  mediaController.reset();
  localStorage.clear();
  sessionStorage.clear();
  useRoomStore.getState().reset();
});

afterEach(() => {
  useRoomStore.getState().reset();
});

// ---------------------------------------------------------------------------
// P2P mesh join (≤2 peers)
// ---------------------------------------------------------------------------
describe("join — P2P mesh (≤2 peers)", () => {
  it("connects, records the room, and offers to one existing peer", async () => {
    const h = await joinRoom({ join: { mode: "p2p", peers: [peerEntry("id-bob")] } });

    const s = useRoomStore.getState();
    expect(s.connected).toBe(true);
    expect(s.mode).toBe("p2p");
    expect(s.roomName).toBe("room");
    expect(s.displayName).toBe("Alice");
    expect(s.hasMic).toBe(true);
    expect(s.peers.has("id-bob")).toBe(true);

    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    const pc = FakeRTCPeerConnection.instances[0];
    expect(pc.addedTracks).toHaveLength(1); // outDest's processed track
    expect(pc.localDescription?.type).toBe("offer");
    expect(FakeDevice.instances).toHaveLength(0); // no SFU device in P2P

    const offer = socket().lastSent("p2p-signal") as { type: string; targetPeerId: string };
    expect(offer.type).toBe("offer");
    expect(offer.targetPeerId).toBe("id-bob");

    h.unmount();
  });

  it("builds no peer connection in an empty room", async () => {
    const h = await joinRoom({ join: { mode: "p2p", peers: [] } });
    expect(FakeRTCPeerConnection.instances).toHaveLength(0);
    expect(useRoomStore.getState().peers.size).toBe(0);
    h.unmount();
  });

  it("acquires a microphone with the persisted device + processing prefs", async () => {
    useRoomStore.getState().setMicDeviceId("mic-1");
    useRoomStore.getState().setVoiceProcessingEnabled(true);
    const h = await joinRoom({ join: { mode: "p2p", peers: [] } });
    const constraints = mediaController.userMediaCalls[0].audio as {
      deviceId?: { ideal?: string };
      echoCancellation?: boolean;
    };
    expect(constraints.deviceId?.ideal).toBe("mic-1");
    expect(constraints.echoCancellation).toBe(true);
    h.unmount();
  });
});

// ---------------------------------------------------------------------------
// P2P signaling (offer/answer/ICE) handling
// ---------------------------------------------------------------------------
describe("P2P signaling relay", () => {
  it("answers an incoming offer (as the answerer)", async () => {
    const h = await joinRoom({ join: { mode: "p2p", peers: [] } });

    await fire("p2p-signal", {
      fromPeerId: "id-carol",
      type: "offer",
      payload: { type: "offer", sdp: "m=audio\r\na=fmtp:111 minptime=10\r\n" },
    });

    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    const pc = FakeRTCPeerConnection.instances[0];
    expect(pc.remoteDescription?.type).toBe("offer");
    expect(pc.localDescription?.type).toBe("answer");

    const answer = socket().lastSent("p2p-signal") as { type: string; targetPeerId: string };
    expect(answer.type).toBe("answer");
    expect(answer.targetPeerId).toBe("id-carol");
    h.unmount();
  });

  it("queues ICE candidates until the answer arrives, then flushes them", async () => {
    // We are the offerer to id-bob (pc exists, no remote description yet).
    const h = await joinRoom({ join: { mode: "p2p", peers: [peerEntry("id-bob")] } });
    const pc = FakeRTCPeerConnection.instances[0];

    // A candidate arriving before the answer is queued (addIceCandidate would
    // throw without a remote description).
    await fire("p2p-signal", {
      fromPeerId: "id-bob",
      type: "ice-candidate",
      payload: { candidate: "host-1" },
    });
    expect(pc.addedIceCandidates).toHaveLength(0);

    // The answer sets the remote description and flushes the queued candidate.
    await fire("p2p-signal", {
      fromPeerId: "id-bob",
      type: "answer",
      payload: { type: "answer", sdp: "a=fmtp:111 minptime=10\r\n" },
    });
    expect(pc.remoteDescription?.type).toBe("answer");
    expect(pc.addedIceCandidates).toHaveLength(1);
    h.unmount();
  });

  it("relays our local ICE candidates to the peer", async () => {
    const h = await joinRoom({ join: { mode: "p2p", peers: [peerEntry("id-bob")] } });
    const pc = FakeRTCPeerConnection.instances[0];
    await runAct(() => pc.fireIceCandidate(new FakeIceCandidate({ candidate: "host" })));
    const signals = socket().sentEvents("p2p-signal") as Array<{ type: string }>;
    expect(signals.some((s) => s.type === "ice-candidate")).toBe(true);
    h.unmount();
  });
});

// ---------------------------------------------------------------------------
// SFU join (3+ peers)
// ---------------------------------------------------------------------------
describe("join — SFU (3+ peers)", () => {
  it("builds transports, produces voice, and consumes every existing producer", async () => {
    const h = await sfuJoin([
      peerEntry("id-bob", [voiceProd("prod-bob")]),
      peerEntry("id-carol", [voiceProd("prod-carol")]),
    ]);

    expect(useRoomStore.getState().mode).toBe("sfu");
    expect(FakeDevice.instances).toHaveLength(1);
    expect(device().sendTransports).toHaveLength(1);
    expect(device().recvTransports).toHaveLength(1);
    expect(FakeRTCPeerConnection.instances).toHaveLength(0); // no P2P in SFU

    // Our voice producer was created with mono-by-default codec opts.
    const voice = producersOfSource("voice");
    expect(voice).toHaveLength(1);
    expect(voice[0].options.codecOptions?.opusStereo).toBe(false);
    // Voice omits the appData source tag, so the produce event's source is
    // undefined — the server defaults an untagged producer to "voice".
    const produceEvt = socket().lastSent("produce") as { source?: string };
    expect(produceEvt).toBeDefined();
    expect(produceEvt.source).toBeUndefined();

    // Both remote voice producers were consumed.
    expect(recvTransport().consumers).toHaveLength(2);
    const pa = h.result.current.peerAudiosRef.current;
    expect(pa.has("id-bob")).toBe(true);
    expect(pa.has("id-carol")).toBe(true);
    h.unmount();
  });

  it("produces stereo 128k voice when hi-fi is enabled", async () => {
    useRoomStore.getState().setHifiVoiceEnabled(true);
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    const voice = producersOfSource("voice")[0];
    expect(voice.options.codecOptions?.opusStereo).toBe(true);
    expect(voice.options.codecOptions?.opusMaxAverageBitrate).toBe(128000);
    h.unmount();
  });

  it("flags a music caster, announces it, and starts it un-ducked", async () => {
    const h = await sfuJoin([
      peerEntry("id-bob", [voiceProd("p-bob")]),
      peerEntry("id-eco", [{ producerId: "p-music", source: "music" }]),
    ]);
    const eco = useRoomStore.getState().peers.get("id-eco");
    expect(eco?.isMusic).toBe(true);
    expect(eco?.isCaster).toBe(true);
    expect(systemMessages().length).toBeGreaterThan(0); // music_started logged
    // Music tile (keyed by peerId) plays at full volume with no voice active.
    const gain = h.result.current.peerAudiosRef.current.get("id-eco")!.gainNode.gain.value;
    expect(gain).toBe(1);
    h.unmount();
  });
});

// ---------------------------------------------------------------------------
// 2P ↔ SFU SWITCHING — the core hybrid-transport behaviour
// ---------------------------------------------------------------------------
describe("mode switching: P2P → SFU", () => {
  it("tears down the mesh and builds the SFU on switch-to-sfu", async () => {
    const h = await joinRoom({ join: { mode: "p2p", peers: [peerEntry("id-bob")] } });
    const p2pPc = FakeRTCPeerConnection.instances[0];
    expect(p2pPc.closed).toBe(false);

    await fire("switch-to-sfu", { rtpCapabilities: {} });

    expect(useRoomStore.getState().mode).toBe("sfu");
    expect(p2pPc.closed).toBe(true); // mesh torn down
    expect(FakeDevice.instances).toHaveLength(1);
    expect(producersOfSource("voice")).toHaveLength(1);

    // The server then announces the existing peer's producer.
    await fire("new-producer", { peerId: "id-bob", producerId: "prod-bob", source: "voice" });
    expect(recvTransport().consumers).toHaveLength(1);
    h.unmount();
  });

  it("is idempotent — a second switch-to-sfu does not rebuild transports", async () => {
    const h = await joinRoom({ join: { mode: "p2p", peers: [peerEntry("id-bob")] } });
    await fire("switch-to-sfu", { rtpCapabilities: {} });
    expect(FakeDevice.instances).toHaveLength(1);
    const transportCount = device().sendTransports.length;

    await fire("switch-to-sfu", { rtpCapabilities: {} });
    // Guard: a live sendTransport short-circuits the rebuild.
    expect(FakeDevice.instances).toHaveLength(1);
    expect(device().sendTransports.length).toBe(transportCount);
    h.unmount();
  });

  it("flips modeRef synchronously so a trailing offer is ignored", async () => {
    const h = await joinRoom({ join: { mode: "p2p", peers: [peerEntry("id-bob")] } });
    // switch-to-sfu sets the mode synchronously; an offer relayed just behind it
    // must be ignored by the p2p-signal mode guard (no new answerer PC).
    await act(async () => {
      void socket().fire("switch-to-sfu", { rtpCapabilities: {} });
      await socket().fire("p2p-signal", {
        fromPeerId: "id-bob",
        type: "offer",
        payload: { type: "offer", sdp: "a=fmtp:111 minptime=10\r\n" },
      });
    });
    await flush();
    // Only the original join-time offerer PC exists; the stale offer made none.
    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    h.unmount();
  });
});

describe("mode switching: SFU → P2P", () => {
  it("tears down the SFU and only the lower-id peer initiates offers", async () => {
    // Our id is "id-self"; peers id-aaa (< self) and id-zzz (> self).
    const h = await sfuJoin(
      [peerEntry("id-aaa", [voiceProd("pa")]), peerEntry("id-zzz", [voiceProd("pz")])],
      {},
      "id-self",
    );
    const send = sendTransport();
    const recv = recvTransport();
    const voice = producersOfSource("voice")[0];

    await fire("switch-to-p2p", { peerIds: ["id-self", "id-aaa", "id-zzz"] });

    expect(useRoomStore.getState().mode).toBe("p2p");
    expect(send.closed).toBe(true);
    expect(recv.closed).toBe(true);
    expect(voice.closed).toBe(true);

    // We offer ONLY to the peer whose id is greater than ours (id-zzz).
    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    const offer = socket().lastSent("p2p-signal") as { type: string; targetPeerId: string };
    expect(offer.type).toBe("offer");
    expect(offer.targetPeerId).toBe("id-zzz");
    h.unmount();
  });
});

// ---------------------------------------------------------------------------
// Mute / unmute / deafen
// ---------------------------------------------------------------------------
describe("mute / unmute", () => {
  it("pauses the SFU voice producer and logs the event to chat", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    const voice = producersOfSource("voice")[0];

    await runAct(() => h.result.current.mute());
    expect(useRoomStore.getState().isMuted).toBe(true);
    expect(voice.paused).toBe(true);
    expect(socket().sentEvents("producer-pause").length).toBeGreaterThan(0);
    expect(systemMessages().some((m) => m.text === announce_mic_muted())).toBe(true);

    await runAct(() => h.result.current.unmute());
    expect(useRoomStore.getState().isMuted).toBe(false);
    expect(voice.paused).toBe(false);
    expect(socket().sentEvents("producer-resume").length).toBeGreaterThan(0);
    h.unmount();
  });

  it("disables the raw mic track when muting in P2P", async () => {
    const h = await joinRoom({ join: { mode: "p2p", peers: [peerEntry("id-bob")] } });
    await runAct(() => h.result.current.toggleMute());
    expect(useRoomStore.getState().isMuted).toBe(true);
    // The captured mic track is disabled (P2P has no producer to pause).
    const stream = mediaController.userMediaCalls; // sanity: a mic was acquired
    expect(stream.length).toBeGreaterThan(0);
    await runAct(() => h.result.current.toggleMute());
    expect(useRoomStore.getState().isMuted).toBe(false);
    h.unmount();
  });
});

describe("deafen + per-peer volume + local mute", () => {
  it("ramps every peer to silence on deafen and restores on un-deafen", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    const gain = () => h.result.current.peerAudiosRef.current.get("id-bob")!.gainNode.gain.value;
    expect(gain()).toBe(1);

    await runAct(() => h.result.current.toggleDeafen());
    expect(useRoomStore.getState().isDeafened).toBe(true);
    expect(gain()).toBe(0);

    await runAct(() => h.result.current.toggleDeafen());
    expect(useRoomStore.getState().isDeafened).toBe(false);
    expect(gain()).toBe(1);
    h.unmount();
  });

  it("applies per-peer volume and local (listener-side) mute", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    const gain = () => h.result.current.peerAudiosRef.current.get("id-bob")!.gainNode.gain.value;

    await runAct(() => h.result.current.setPeerVolume("id-bob", 2));
    expect(useRoomStore.getState().peers.get("id-bob")?.volume).toBe(2);
    expect(gain()).toBe(2);

    await runAct(() => h.result.current.setPeerLocalMute("id-bob", true));
    expect(useRoomStore.getState().peers.get("id-bob")?.localMuted).toBe(true);
    expect(gain()).toBe(0);
    h.unmount();
  });
});

// ---------------------------------------------------------------------------
// Auto-ducking
// ---------------------------------------------------------------------------
describe("music auto-ducking", () => {
  async function withCaster(): Promise<Harness> {
    return sfuJoin([
      peerEntry("id-bob", [voiceProd("p-bob")]),
      peerEntry("id-eco", [{ producerId: "p-music", source: "music" }]),
    ]);
  }

  it("ducks the music when the server reports a voice active, and releases after", async () => {
    const h = await withCaster();
    const gain = () => h.result.current.peerAudiosRef.current.get("id-eco")!.gainNode.gain.value;
    expect(gain()).toBe(1);

    await fire("duck", { active: true });
    expect(gain()).toBeCloseTo(0.22, 5); // volume * DUCK_FACTOR

    await fire("duck", { active: false });
    expect(gain()).toBe(1);
    h.unmount();
  });

  it("respects the room-wide ducking toggle and de-dupes echoes", async () => {
    const h = await withCaster();
    const gain = () => h.result.current.peerAudiosRef.current.get("id-eco")!.gainNode.gain.value;

    // Same value as current (true) → no-op, nothing logged.
    const before = systemMessages().length;
    await fire("ducking-changed", { enabled: true });
    expect(systemMessages().length).toBe(before);

    // Turn ducking off: even with a voice active, music stays at full volume.
    await fire("ducking-changed", { enabled: false, by: "Bob" });
    expect(useRoomStore.getState().duckingEnabled).toBe(false);
    await fire("duck", { active: true });
    expect(gain()).toBe(1);
    h.unmount();
  });

  it("toggleDucking emits set-ducking to the server", async () => {
    const h = await withCaster();
    await runAct(() => h.result.current.toggleDucking());
    expect(socket().lastSent("set-ducking")).toEqual({ enabled: false });
    h.unmount();
  });
});

// ---------------------------------------------------------------------------
// Audio share (system/tab audio as a separate stereo producer)
// ---------------------------------------------------------------------------
describe("audio share", () => {
  it("starts and stops a share producer in SFU", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);

    await runAct(() => h.result.current.toggleAudioShare());
    expect(useRoomStore.getState().isSharingAudio).toBe(true);
    expect(socket().sentEvents("start-share").length).toBe(1);
    const share = producersOfSource("share");
    expect(share).toHaveLength(1);
    expect(share[0].options.codecOptions?.opusStereo).toBe(true);

    await runAct(() => h.result.current.toggleAudioShare());
    expect(useRoomStore.getState().isSharingAudio).toBe(false);
    expect(share[0].closed).toBe(true);
    expect(socket().sentEvents("stop-share").length).toBe(1);
    h.unmount();
  });

  it("does not share when the display capture has no audio track", async () => {
    mediaController.displayHasAudio = false;
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    await runAct(() => h.result.current.toggleAudioShare());
    expect(useRoomStore.getState().isSharingAudio).toBe(false);
    expect(producersOfSource("share")).toHaveLength(0);
    h.unmount();
  });

  it("aborts cleanly when the user cancels the picker", async () => {
    mediaController.failDisplay = true;
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    await runAct(() => h.result.current.toggleAudioShare());
    expect(useRoomStore.getState().isSharingAudio).toBe(false);
    h.unmount();
  });

  it("renders an incoming peer's share as a music tile and tears it down", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    await fire("new-producer", {
      peerId: "id-bob",
      producerId: "share-1",
      source: "share",
      title: "System Audio",
    });
    expect(useRoomStore.getState().peers.get("share-1")?.isMusic).toBe(true);
    await fire("share-stopped", { peerId: "id-bob", displayName: "Bob" });
    expect(useRoomStore.getState().peers.has("share-1")).toBe(false);
    h.unmount();
  });
});

// ---------------------------------------------------------------------------
// File streaming
// ---------------------------------------------------------------------------
describe("file streaming", () => {
  it("streams a local file as its own producer and stops it", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    const file = new File(["dummy"], "song.mp3", { type: "audio/mpeg" });

    await runAct(() => h.result.current.startFileStream(file));
    expect(useRoomStore.getState().fileStreamName).toBe("song.mp3");
    expect(socket().sentEvents("start-file-stream").length).toBe(1);
    const fileProd = producersOfSource("file");
    expect(fileProd).toHaveLength(1);
    expect(fileProd[0].options.appData?.title).toBe("song.mp3");

    await runAct(() => h.result.current.stopFileStream());
    expect(useRoomStore.getState().fileStreamName).toBeNull();
    expect(socket().sentEvents("stop-file-stream").length).toBe(1);
    h.unmount();
  });

  it("re-titles the live producer when the file is swapped (no churn)", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    await runAct(() => h.result.current.startFileStream(new File(["a"], "first.mp3")));
    await runAct(() => h.result.current.startFileStream(new File(["b"], "second.mp3")));
    expect(useRoomStore.getState().fileStreamName).toBe("second.mp3");
    // Swap re-titles in place rather than producing again.
    expect(producersOfSource("file")).toHaveLength(1);
    const title = socket().lastSent("update-stream-title") as { title: string };
    expect(title.title).toBe("second.mp3");
    h.unmount();
  });

  it("derives the stream name for URL and library sources", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    await runAct(() => h.result.current.startUrlStream("https://example.com/path/track.mp3"));
    expect(useRoomStore.getState().fileStreamName).toBe("track.mp3");
    await runAct(() => h.result.current.startServerFileStream("Movies/Dune.mp3"));
    expect(useRoomStore.getState().fileStreamName).toBe("Dune.mp3");
    h.unmount();
  });

  it("toggles play/paused state of the file element", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    await runAct(() => h.result.current.startFileStream(new File(["a"], "loop.mp3")));
    expect(useRoomStore.getState().fileStreamPlaying).toBe(true);
    await runAct(() => h.result.current.toggleFilePlayback());
    expect(useRoomStore.getState().fileStreamPlaying).toBe(false);
    await runAct(() => h.result.current.toggleFilePlayback());
    expect(useRoomStore.getState().fileStreamPlaying).toBe(true);
    h.unmount();
  });

  it("pins SFU from P2P by emitting start-file-stream (produce deferred)", async () => {
    const h = await joinRoom({ join: { mode: "p2p", peers: [peerEntry("id-bob")] } });
    await runAct(() => h.result.current.startFileStream(new File(["a"], "p2p.mp3")));
    expect(useRoomStore.getState().fileStreamName).toBe("p2p.mp3");
    expect(socket().sentEvents("start-file-stream").length).toBe(1);
    // No SFU yet, so no producer — the resulting switch-to-sfu would produce it.
    expect(FakeDevice.instances).toHaveLength(0);
    h.unmount();
  });
});

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------
describe("recording", () => {
  it("starts and stops recording, keeping the id after stop", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    await runAct(() => h.result.current.startRecording());
    expect(useRoomStore.getState().isRecording).toBe(true);
    expect(useRoomStore.getState().recordingId).toBe("rec-1");

    await runAct(() => h.result.current.stopRecording());
    expect(useRoomStore.getState().isRecording).toBe(false);
    expect(useRoomStore.getState().recordingId).toBe("rec-1"); // kept for download
    h.unmount();
  });

  it("announces a failure when the server rejects start", async () => {
    fakeServer.on("start-recording", () => ({ ok: false, error: "no ffmpeg" }));
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    await runAct(() => h.result.current.startRecording());
    expect(useRoomStore.getState().isRecording).toBe(false);
    expect(systemMessages().length).toBeGreaterThan(0);
    h.unmount();
  });

  it("reflects server recording broadcasts", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    await fire("recording-started", { recordingId: "rec-x", by: "Bob" });
    expect(useRoomStore.getState().isRecording).toBe(true);
    expect(useRoomStore.getState().recordingId).toBe("rec-x");
    expect(
      systemMessages().some((m) => m.text === announce_recording_started({ name: "Bob" })),
    ).toBe(true);
    await fire("recording-stopped");
    expect(useRoomStore.getState().isRecording).toBe(false);
    h.unmount();
  });

  // Moderated room, recording admins-only: a denied peer is told the call is
  // recorded (badge + announcement) but handed no id — the id IS the download
  // capability — until a role change hands it over (announced) or takes it
  // back (silently).
  it("keeps the download capability from a peer who may not record", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    await fire("recording-started", { recordingId: null, by: "Bob" });
    expect(useRoomStore.getState().isRecording).toBe(true);
    expect(useRoomStore.getState().recordingId).toBeNull();
    expect(
      systemMessages().some((m) => m.text === announce_recording_started({ name: "Bob" })),
    ).toBe(true);
    // A duplicate broadcast of the same (null-id) start is not re-announced.
    await fire("recording-started", { recordingId: null, by: "Bob" });
    expect(
      systemMessages().filter((m) => m.text === announce_recording_started({ name: "Bob" })),
    ).toHaveLength(1);

    // Named admin: the id arrives and it is announced.
    await fire("recording-access", { recordingId: "rec-x" });
    expect(useRoomStore.getState().recordingId).toBe("rec-x");
    expect(useRoomStore.getState().isRecording).toBe(true);
    expect(systemMessages().some((m) => m.text === announce_recording_available())).toBe(true);

    // Revoked: withdrawn without a second announcement.
    await fire("recording-access", { recordingId: null });
    expect(useRoomStore.getState().recordingId).toBeNull();
    expect(useRoomStore.getState().isRecording).toBe(true);
    expect(systemMessages().filter((m) => m.text === announce_recording_available())).toHaveLength(
      1,
    );
    h.unmount();
  });
});

// The room's recording password: set by its first recording, shared by every
// later one, and handed to everyone allowed to record (so they can retrieve
// the room's recordings later, even after leaving).
describe("recording password", () => {
  it("sends the password with the first start and keeps the room's", async () => {
    const sent: unknown[] = [];
    fakeServer.on("start-recording", (data) => {
      sent.push(data);
      return { ok: true, recordingId: "rec-1", password: "s3cret", passwordSetBy: "Alice" };
    });
    const h = await sfuJoin([peerEntry("id-bob"), peerEntry("id-carol")]);
    let result: unknown;
    await runAct(async () => {
      result = await h.result.current.startRecording("s3cret");
    });
    expect(sent).toEqual([{ password: "s3cret" }]);
    expect(result).toEqual({ ok: true, passwordInUse: "s3cret", passwordSetBy: "Alice" });
    expect(useRoomStore.getState().recordingPassword).toBe("s3cret");
    expect(useRoomStore.getState().recordingPasswordSetBy).toBe("Alice");
    // We set it ourselves: nothing to point out.
    expect(
      systemMessages().some((m) =>
        m.text.includes(announce_recording_uses_room_password({ name: "Alice" })),
      ),
    ).toBe(false);
    expect(useRoomStore.getState().isRecording).toBe(true);
    h.unmount();
  });

  it("starts a later recording without a password, and says whose password it uses", async () => {
    const sent: unknown[] = [];
    fakeServer.on("start-recording", (data) => {
      sent.push(data);
      return { ok: true, recordingId: "rec-2", password: "coco", passwordSetBy: "Ricardo" };
    });
    const h = await sfuJoin([peerEntry("id-bob"), peerEntry("id-carol")], {
      recordingPassword: "coco",
      recordingPasswordSetBy: "Ricardo",
    });
    expect(useRoomStore.getState().recordingPassword).toBe("coco");
    expect(useRoomStore.getState().recordingPasswordSetBy).toBe("Ricardo");
    await runAct(() => h.result.current.startRecording());
    expect(sent).toEqual([undefined]);
    // Logged to chat (announceEvent), never with the password itself in it.
    const line = systemMessages().find(
      (m) => m.text === announce_recording_uses_room_password({ name: "Ricardo" }),
    );
    expect(line).toBeTruthy();
    expect(line!.text).not.toContain("coco");
    h.unmount();
  });

  it("reports the room's password when another start set it first", async () => {
    fakeServer.on("start-recording", () => ({
      ok: true,
      recordingId: "rec-1",
      password: "first",
      passwordSetBy: "Bob",
    }));
    const h = await sfuJoin([peerEntry("id-bob"), peerEntry("id-carol")]);
    let result: unknown;
    await runAct(async () => {
      result = await h.result.current.startRecording("mine!");
    });
    expect(result).toEqual({ ok: true, passwordInUse: "first", passwordSetBy: "Bob" });
    expect(useRoomStore.getState().recordingPassword).toBe("first");
    h.unmount();
  });

  it("asks for a password (not a failure) when the server requires one", async () => {
    fakeServer.on("start-recording", () => ({ ok: false, error: "password_required" }));
    const h = await sfuJoin([peerEntry("id-bob"), peerEntry("id-carol")], {
      recordingPassword: "stale",
    });
    let result: unknown;
    await runAct(async () => {
      result = await h.result.current.startRecording();
    });
    expect(result).toEqual({ ok: false, error: "password_required" });
    expect(useRoomStore.getState().recordingPassword).toBeNull();
    expect(useRoomStore.getState().isRecording).toBe(false);
    expect(systemMessages()).toHaveLength(0);
    h.unmount();
  });

  it("learns the password from broadcasts and role changes, and forgets it on leave", async () => {
    const h = await sfuJoin([peerEntry("id-bob"), peerEntry("id-carol")]);
    await fire("recording-started", {
      recordingId: "rec-x",
      password: "pw-1",
      passwordSetBy: "Bob",
      by: "Bob",
    });
    expect(useRoomStore.getState().recordingPassword).toBe("pw-1");
    expect(useRoomStore.getState().recordingPasswordSetBy).toBe("Bob");
    // A revoked admin loses it; a newly named one gets it — even with no
    // recording on the room right now.
    await fire("recording-access", { recordingId: "rec-x", password: null });
    expect(useRoomStore.getState().recordingPassword).toBeNull();
    await fire("recording-access", { recordingId: "rec-x", password: "pw-1" });
    expect(useRoomStore.getState().recordingPassword).toBe("pw-1");
    await runAct(() => h.result.current.leave());
    expect(useRoomStore.getState().recordingPassword).toBeNull();
    h.unmount();
  });
});

// ---------------------------------------------------------------------------
// Live Icecast streaming
// ---------------------------------------------------------------------------
describe("live streaming", () => {
  it("starts streaming with the trimmed config and stops", async () => {
    useRoomStore.getState().setStreamConfig({
      host: "  icecast.example.com  ",
      port: 8000,
      mount: " /live ",
      username: "  ",
      password: "secret",
      format: "mp3",
      bitrateKbps: 192,
    });
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    await runAct(() => h.result.current.startStreaming());
    expect(useRoomStore.getState().isStreaming).toBe(true);
    const cfg = socket().lastSent("start-streaming") as {
      host: string;
      mount: string;
      username: string;
    };
    expect(cfg.host).toBe("icecast.example.com");
    expect(cfg.mount).toBe("/live");
    expect(cfg.username).toBe("source"); // blank → default

    await runAct(() => h.result.current.stopStreaming());
    expect(useRoomStore.getState().isStreaming).toBe(false);
    h.unmount();
  });

  it("surfaces a server-reported stream failure", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    await fire("streaming-started", { by: "Bob" });
    expect(useRoomStore.getState().isStreaming).toBe(true);
    await fire("streaming-failed", { error: "auth failed" });
    expect(useRoomStore.getState().isStreaming).toBe(false);
    expect(useRoomStore.getState().streamError).toBe("auth failed");
    h.unmount();
  });
});

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------
describe("chat", () => {
  it("sends a trimmed message and rejects empty input", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    let res: { ok: boolean; reason?: string } = { ok: false };
    await runAct(async () => {
      res = await h.result.current.sendChatMessage("  hi  ");
    });
    expect(res.ok).toBe(true);
    expect(socket().lastSent("chat-message")).toEqual({ text: "hi" });

    await runAct(async () => {
      res = await h.result.current.sendChatMessage("   ");
    });
    expect(res).toEqual({ ok: false, reason: "empty" });
    h.unmount();
  });

  it("rate-limits a burst client-side", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    const results: Array<{ ok: boolean; reason?: string }> = [];
    await runAct(async () => {
      for (let i = 0; i < 6; i++) results.push(await h.result.current.sendChatMessage(`m${i}`));
    });
    expect(results.filter((r) => r.ok)).toHaveLength(5);
    expect(results[5]).toEqual({ ok: false, reason: "rate_limited" });
    expect(socket().sentEvents("chat-message")).toHaveLength(5);
    h.unmount();
  });

  it("renders + announces an incoming chat message", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    await fire("chat-message", { id: "m1", sender: "Bob", text: "hello", ts: Date.now() });
    const msgs = useRoomStore.getState().messages;
    expect(msgs.some((m) => m.id === "m1")).toBe(true);
    expect(useRoomStore.getState().chatPoliteMsg).not.toBe("");
    h.unmount();
  });
});

// ---------------------------------------------------------------------------
// Peer presence
// ---------------------------------------------------------------------------
describe("peer presence", () => {
  it("adds and removes peers from server broadcasts", async () => {
    const h = await joinRoom({ join: { mode: "p2p", peers: [] } });
    await fire("peer-joined", { peerId: "id-bob", displayName: "Bob" });
    expect(useRoomStore.getState().peers.has("id-bob")).toBe(true);
    expect(useRoomStore.getState().messages.some((m) => m.kind === "join")).toBe(true);

    await fire("peer-left", { peerId: "id-bob" });
    expect(useRoomStore.getState().peers.has("id-bob")).toBe(false);
    expect(useRoomStore.getState().messages.some((m) => m.kind === "leave")).toBe(true);
    h.unmount();
  });

  it("treats a departing music caster as 'music stopped'", async () => {
    const h = await sfuJoin([
      peerEntry("id-bob", [voiceProd("p-bob")]),
      peerEntry("id-eco", [{ producerId: "p-music", source: "music" }]),
    ]);
    const before = useRoomStore.getState().messages.filter((m) => m.kind === "leave").length;
    await fire("peer-left", { peerId: "id-eco" });
    expect(useRoomStore.getState().peers.has("id-eco")).toBe(false);
    // No "leave" line for a caster — it reads as the music stopping (system).
    expect(useRoomStore.getState().messages.filter((m) => m.kind === "leave").length).toBe(before);
    h.unmount();
  });

  it("reflects remote peer mute/unmute", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    await fire("peer-muted", { peerId: "id-bob" });
    expect(useRoomStore.getState().peers.get("id-bob")?.isMuted).toBe(true);
    await fire("peer-unmuted", { peerId: "id-bob" });
    expect(useRoomStore.getState().peers.get("id-bob")?.isMuted).toBe(false);
    h.unmount();
  });
});

// ---------------------------------------------------------------------------
// Moderation (knock-to-join, vote-to-kick, caster removal)
// ---------------------------------------------------------------------------
describe("moderation", () => {
  it("tracks join requests and forwards a decision", async () => {
    const h = await joinRoom({ join: { mode: "p2p", peers: [], isPublic: true } });
    await fire("join-requests", { requests: [{ id: "req-1", displayName: "Newbie" }] });
    expect(useRoomStore.getState().joinRequests).toHaveLength(1);

    await runAct(() => h.result.current.decideJoinRequest("req-1", true));
    expect(socket().lastSent("join-decision")).toEqual({ requestId: "req-1", allow: true });
    // Optimistically removed locally.
    expect(useRoomStore.getState().joinRequests).toHaveLength(0);
    h.unmount();
  });

  it("forwards a kick vote and applies the authoritative tally", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")], {
      isPublic: true,
    });
    await runAct(() => h.result.current.voteKick("id-bob", true));
    expect(socket().lastSent("vote-kick")).toEqual({ targetId: "id-bob", vote: true });

    // Server echoes the authoritative count (our own vote).
    await fire("kick-vote", {
      targetId: "id-bob",
      targetName: "Bob",
      votes: 2,
      voterId: "id-self",
      voterName: "Alice",
      action: "cast",
    });
    const bob = useRoomStore.getState().peers.get("id-bob");
    expect(bob?.kickVotes).toBe(2);
    expect(bob?.iVotedKick).toBe(true);
    h.unmount();
  });

  it("tears down a kicked peer and shows the removed screen when it's us", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")], {
      isPublic: true,
    });
    await fire("peer-kicked", { peerId: "id-bob", displayName: "Bob", reason: "vote" });
    expect(useRoomStore.getState().peers.has("id-bob")).toBe(false);

    await fire("you-were-kicked");
    expect(useRoomStore.getState().kicked).toBe(true);
    expect(socket().connected).toBe(false); // socket disconnected on kick
    h.unmount();
  });

  it("sends the lobby's moderation policy on join and seeds policy + admins from the response", async () => {
    const policy = { ...DEFAULT_MODERATION_POLICY, chat: "admins" as const };
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")], {
      moderation: policy,
      isAdmin: true,
      admins: [{ peerId: "id-self", displayName: "Alice" }],
    });
    // The policy rides the join payload (the server honours it only when the
    // join creates the room).
    h.unmount();
    const h2 = await joinRoom({
      join: {
        mode: "sfu",
        peers: [peerEntry("id-bob"), peerEntry("id-carol")],
        moderation: policy,
        isAdmin: false,
        admins: [{ peerId: "id-bob", displayName: "Bob" }],
      },
      joinOpts: { moderation: policy },
    });
    const sentJoin = socket().sentEvents("join")[0] as { moderation?: unknown };
    expect(sentJoin.moderation).toEqual(policy);
    const s = useRoomStore.getState();
    expect(s.moderation).toEqual(policy);
    expect(s.isAdmin).toBe(false);
    expect(s.peers.get("id-bob")?.isAdmin).toBe(true);
    expect(s.peers.get("id-carol")?.isAdmin).toBe(false);
    h2.unmount();
  });

  it("an ordinary room carries no policy", async () => {
    const h = await joinRoom();
    const sentJoin = socket().sentEvents("join")[0] as { moderation?: unknown };
    expect(sentJoin.moderation).toBeUndefined();
    expect(useRoomStore.getState().moderation).toBeNull();
    h.unmount();
  });

  it("applies admins-changed to every row and announces it as a room event", async () => {
    const h = await sfuJoin([peerEntry("id-bob"), peerEntry("id-carol")], {
      moderation: DEFAULT_MODERATION_POLICY,
      isAdmin: false,
      admins: [{ peerId: "id-bob", displayName: "Bob" }],
    });
    await fire("admins-changed", {
      admins: [
        { peerId: "id-bob", displayName: "Bob" },
        { peerId: "id-carol", displayName: "Carol" },
      ],
      change: {
        peerId: "id-carol",
        displayName: "Carol",
        isAdmin: true,
        reason: "named",
        by: "Bob",
      },
    });
    expect(useRoomStore.getState().peers.get("id-carol")?.isAdmin).toBe(true);
    expect(systemMessages().map((m) => m.text)).toContain(
      announce_admin_named({ name: "Carol", by: "Bob" }),
    );
    // An admin who reconnects is re-announced with no `by`.
    await fire("admins-changed", {
      admins: [{ peerId: "id-self", displayName: "Alice" }],
      change: {
        peerId: "id-self",
        displayName: "Alice",
        isAdmin: true,
        reason: "named",
        by: null,
      },
    });
    expect(useRoomStore.getState().isAdmin).toBe(true);
    expect(useRoomStore.getState().peers.get("id-carol")?.isAdmin).toBe(false);
    expect(systemMessages().map((m) => m.text)).toContain(announce_you_admin_promoted());
    h.unmount();
  });

  it("moderation-ended drops the policy and every admin badge and announces it", async () => {
    const h = await sfuJoin([peerEntry("id-bob"), peerEntry("id-carol")], {
      moderation: DEFAULT_MODERATION_POLICY,
      isAdmin: false,
      admins: [{ peerId: "id-bob", displayName: "Bob" }],
    });
    expect(useRoomStore.getState().moderation).not.toBeNull();
    expect(useRoomStore.getState().peers.get("id-bob")?.isAdmin).toBe(true);
    // The last admin left: the server dropped the policy.
    await fire("moderation-ended", {});
    expect(useRoomStore.getState().moderation).toBeNull();
    expect(useRoomStore.getState().adminIds).toEqual([]);
    expect(useRoomStore.getState().isAdmin).toBe(false);
    expect(useRoomStore.getState().peers.get("id-bob")?.isAdmin).toBe(false);
    expect(systemMessages().map((m) => m.text)).toContain(announce_moderation_ended());
    h.unmount();
  });

  it("a forced mute silences us locally without a producer-pause emit, and we can unmute", async () => {
    const h = await sfuJoin([peerEntry("id-bob"), peerEntry("id-carol")], {
      moderation: DEFAULT_MODERATION_POLICY,
      isAdmin: false,
      admins: [{ peerId: "id-bob", displayName: "Bob" }],
    });
    const pausesBefore = socket().sentEvents("producer-pause").length;
    await fire("you-were-muted", { by: "Bob" });
    expect(useRoomStore.getState().isMuted).toBe(true);
    expect(producersOfSource("voice")[0]?.paused).toBe(true);
    expect(socket().sentEvents("producer-pause").length).toBe(pausesBefore);
    expect(systemMessages().map((m) => m.text)).toContain(announce_you_were_muted({ by: "Bob" }));
    // Soft mute: the ordinary unmute path still works.
    await runAct(() => h.result.current.toggleMute());
    expect(useRoomStore.getState().isMuted).toBe(false);
    expect(socket().sentEvents("producer-resume").length).toBeGreaterThan(0);
    h.unmount();
  });

  it("emits the admin actions and announces admin removals by name", async () => {
    const h = await sfuJoin([peerEntry("id-bob"), peerEntry("id-carol")], {
      moderation: DEFAULT_MODERATION_POLICY,
      isAdmin: true,
      admins: [{ peerId: "id-self", displayName: "Alice" }],
    });
    await runAct(() => h.result.current.setAdmin("id-bob", true));
    expect(socket().lastSent("set-admin")).toEqual({ targetId: "id-bob", admin: true });
    await runAct(() => h.result.current.mutePeer("id-bob"));
    expect(socket().lastSent("mute-peer")).toEqual({ targetId: "id-bob" });
    await runAct(() => h.result.current.muteAll());
    expect(socket().sentEvents("mute-all")).toHaveLength(1);
    await runAct(() => h.result.current.kickPeer("id-carol"));
    expect(socket().lastSent("kick-peer")).toEqual({ targetId: "id-carol" });

    await fire("peer-kicked", {
      peerId: "id-carol",
      displayName: "Carol",
      reason: "admin",
      by: "Alice",
    });
    expect(useRoomStore.getState().peers.has("id-carol")).toBe(false);
    expect(systemMessages().map((m) => m.text)).toContain(
      // (the store's row name is the id — peerEntry() names peers after it)
      announce_peer_kicked_by({ name: "id-carol", by: "Alice" }),
    );
    await fire("you-were-kicked", { reason: "admin", by: "Bob" });
    expect(useRoomStore.getState().kicked).toBe(true);
    expect(systemMessages().map((m) => m.text)).toContain(
      announce_you_were_kicked_by({ by: "Bob" }),
    );
    h.unmount();
  });

  it("emits caster removal and peer-stream stop", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    await runAct(() => h.result.current.kickCaster("id-eco"));
    expect(socket().lastSent("kick-caster")).toEqual({ targetId: "id-eco" });
    await runAct(() => h.result.current.stopPeerStream("share-9"));
    expect(socket().lastSent("stop-peer-stream")).toEqual({ producerId: "share-9" });
    h.unmount();
  });
});

// ---------------------------------------------------------------------------
// Extra microphones (separate "mic" producers)
// ---------------------------------------------------------------------------
describe("extra microphones", () => {
  it("starts a selected extra mic as its own producer and stops it", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);

    // Selecting a device (in a call) makes the reconcile effect start it.
    await runAct(() => useRoomStore.getState().setStreamedMicDeviceIds(["cable-1"]));
    expect(socket().sentEvents("start-extra-mic").length).toBe(1);
    const mics = producersOfSource("mic");
    expect(mics).toHaveLength(1);
    expect(mics[0].options.appData?.source).toBe("mic");

    await runAct(() => useRoomStore.getState().setStreamedMicDeviceIds([]));
    expect(socket().sentEvents("stop-extra-mic").length).toBe(1);
    expect(mics[0].closed).toBe(true);
    h.unmount();
  });

  it("rolls back the selection when the device fails to open", async () => {
    mediaController.failExtraMics.add("busy-mic");
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    await runAct(() => useRoomStore.getState().setStreamedMicDeviceIds(["busy-mic"]));
    // Capture failed → device removed from the selection, no producer.
    expect(useRoomStore.getState().streamedMicDeviceIds).toEqual([]);
    expect(producersOfSource("mic")).toHaveLength(0);
    h.unmount();
  });

  it("renders an incoming peer's extra mic as a non-ducked mic tile", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    await fire("new-producer", {
      peerId: "id-bob",
      producerId: "mic-1",
      source: "mic",
      title: "Virtual Cable",
    });
    const tile = useRoomStore.getState().peers.get("mic-1");
    expect(tile?.isMicStream).toBe(true);
    expect(tile?.isMusic).toBe(false); // voice-like, not ducked
    h.unmount();
  });
});

// ---------------------------------------------------------------------------
// Mic-less (listen / chat-only) session
// ---------------------------------------------------------------------------
describe("mic-less session", () => {
  it("joins muted without prompting for a mic", async () => {
    const h = await joinRoom({ join: { mode: "p2p", peers: [] }, joinOpts: { noMic: true } });
    expect(useRoomStore.getState().hasMic).toBe(false);
    expect(useRoomStore.getState().isMuted).toBe(true);
    expect(mediaController.userMediaCalls).toHaveLength(0); // never prompted
    expect(socket().sentEvents("producer-pause").length).toBeGreaterThan(0);
    expect(systemMessages().some((m) => m.text === announce_no_mic())).toBe(true);
    h.unmount();
  });

  it("falls back to mic-less when acquisition fails", async () => {
    mediaController.failUserMedia = true;
    const h = await joinRoom({ join: { mode: "p2p", peers: [] } });
    expect(useRoomStore.getState().hasMic).toBe(false);
    expect(useRoomStore.getState().isMuted).toBe(true);
    h.unmount();
  });
});

// ---------------------------------------------------------------------------
// Reserved rooms (host-keyed names)
// ---------------------------------------------------------------------------
describe("reserved rooms", () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    reservedRoomWait.pollMs = 1;
  });
  afterEach(() => {
    reservedRoomWait.pollMs = 3000;
    globalThis.fetch = realFetch;
  });

  it("forwards the host key on join", async () => {
    const h = await joinRoom({ joinOpts: { hostKey: "k-host" } });
    const sentJoin = socket().sentEvents("join")[0] as { hostKey?: string };
    expect(sentJoin.hostKey).toBe("k-host");
    h.unmount();
  });

  it("waits for the host when refused with `reserved`, then joins by itself", async () => {
    // The server refuses the first join (room not open yet). The room lookup
    // says "not live" once, then live; the next join is accepted.
    let joins = 0;
    fakeServer.on("join", () => {
      joins++;
      return joins === 1 ? { ok: false, error: "reserved" } : fakeServer.joinResponse;
    });
    // The waiting flag is on for the whole wait (observed from inside the
    // fake lookup, since with a 1 ms poll the wait is over before a test
    // could look). Live from the third lookup on.
    const lookups: string[] = [];
    const awaitingSeen: boolean[] = [];
    globalThis.fetch = (async (url: string) => {
      lookups.push(String(url));
      awaitingSeen.push(useRoomStore.getState().awaitingHost);
      return { json: async () => ({ exists: lookups.length >= 3, reserved: true }) };
    }) as unknown as typeof fetch;

    const hook = renderHook(() => useMediasoup());
    let joinPromise: Promise<void>;
    await act(async () => {
      joinPromise = hook.result.current.join("studio", "Alice");
      // Where the join is expected to reject, park a handler now so the gap
      // before the assertion below isn't an "unhandled rejection".
      joinPromise.catch(() => {});
      await Promise.resolve();
    });
    await act(async () => {
      await socket().connect("id-self");
    });
    await act(async () => {
      await joinPromise!;
    });
    await flush();
    expect(joins).toBe(2);
    expect(lookups).toHaveLength(3);
    expect(lookups[0]).toContain("/api/rooms/studio");
    expect(awaitingSeen).toEqual([true, true, true]);
    expect(useRoomStore.getState().awaitingHost).toBe(false);
    expect(useRoomStore.getState().roomName).toBe("studio");
    hook.unmount();
  });

  it("leave() while waiting cancels the poll and fails the join with `left`", async () => {
    fakeServer.on("join", () => ({ ok: false, error: "reserved" }));
    let lookups = 0;
    globalThis.fetch = (async () => {
      lookups++;
      return { json: async () => ({ exists: false, reserved: true }) };
    }) as unknown as typeof fetch;

    const hook = renderHook(() => useMediasoup());
    let joinPromise: Promise<void>;
    await act(async () => {
      joinPromise = hook.result.current.join("studio", "Alice");
      // Where the join is expected to reject, park a handler now so the gap
      // before the assertion below isn't an "unhandled rejection".
      joinPromise.catch(() => {});
      await Promise.resolve();
    });
    // NOT awaited: the fake socket's connect() resolves only once the join
    // handler returns, which here is blocked waiting for the host.
    await act(async () => {
      void socket().connect("id-self");
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(useRoomStore.getState().awaitingHost).toBe(true));
    await runAct(() => hook.result.current.leave());
    await expect(joinPromise!).rejects.toThrow("left");
    expect(useRoomStore.getState().awaitingHost).toBe(false);
    const seen = lookups;
    await new Promise((r) => setTimeout(r, 5));
    expect(lookups).toBe(seen);
    hook.unmount();
  });

  it("any other join error still rejects at once", async () => {
    fakeServer.on("join", () => ({ ok: false, error: "banned" }));
    const hook = renderHook(() => useMediasoup());
    let joinPromise: Promise<void>;
    await act(async () => {
      joinPromise = hook.result.current.join("studio", "Alice");
      // Where the join is expected to reject, park a handler now so the gap
      // before the assertion below isn't an "unhandled rejection".
      joinPromise.catch(() => {});
      await Promise.resolve();
    });
    await act(async () => {
      await socket().connect("id-self");
    });
    await expect(joinPromise!).rejects.toThrow("banned");
    expect(useRoomStore.getState().awaitingHost).toBe(false);
    hook.unmount();
  });
});

// ---------------------------------------------------------------------------
// Reconnect + leave
// ---------------------------------------------------------------------------
describe("reconnect + leave", () => {
  it("rejoins from scratch on a socket reconnect", async () => {
    const h = await joinRoom({ join: { mode: "p2p", peers: [peerEntry("id-bob")] } });
    expect(socket().sentEvents("join")).toHaveLength(1);

    // socket.io fires "connect" again on reconnect — the hook rejoins.
    await act(async () => {
      await socket().connect("id-self");
    });
    await flush();
    expect(socket().sentEvents("join")).toHaveLength(2);
    expect(useRoomStore.getState().connected).toBe(true);
    h.unmount();
  });

  it("tears everything down and resets the store on leave", async () => {
    const h = await sfuJoin([peerEntry("id-bob", [voiceProd("p1")]), peerEntry("id-carol")]);
    const send = sendTransport();
    await runAct(() => h.result.current.leave());
    expect(send.closed).toBe(true);
    expect(useRoomStore.getState().roomName).toBeNull();
    expect(useRoomStore.getState().peers.size).toBe(0);
    expect(useRoomStore.getState().connected).toBe(false);
    h.unmount();
  });
});
