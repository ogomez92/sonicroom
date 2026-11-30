import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { liveStatus, startStatusServer, type LiveRoom } from "./status.js";

describe("liveStatus", () => {
  it("is idle with no rooms", () => {
    assert.deepEqual(liveStatus([]), {
      idle: true,
      rooms: 0,
      participants: 0,
      recording: 0,
      streaming: 0,
    });
  });
  it("counts people, recordings and streams", () => {
    const s = liveStatus([
      { participants: 2, recording: true, streaming: false },
      { participants: 1, recording: false, streaming: true },
      { participants: 0, recording: false, streaming: false },
    ]);
    assert.deepEqual(s, { idle: false, rooms: 2, participants: 3, recording: 1, streaming: 1 });
  });
  it("is not idle while a recording runs in an otherwise empty room", () => {
    assert.equal(liveStatus([{ participants: 0, recording: true, streaming: false }]).idle, false);
  });
});

describe("startStatusServer", () => {
  let rooms: LiveRoom[] = [];
  const server = startStatusServer(() => rooms, 0);
  after(() => server.close());

  it("serves GET /status on loopback only", async () => {
    if (!server.listening) await once(server, "listening");
    const addr = server.address() as AddressInfo;
    assert.equal(addr.address, "127.0.0.1");
    const base = `http://127.0.0.1:${addr.port}`;
    assert.equal(((await (await fetch(`${base}/status`)).json()) as { idle: boolean }).idle, true);
    rooms = [{ participants: 1, recording: false, streaming: false }];
    const live = (await (await fetch(`${base}/status`)).json()) as { participants: number };
    assert.equal(live.participants, 1);
    assert.equal((await fetch(`${base}/other`)).status, 404);
    assert.equal((await fetch(`${base}/status`, { method: "POST" })).status, 404);
  });
});
