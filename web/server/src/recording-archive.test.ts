import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_RECORDINGS_DIR,
  claimRecordingPassword,
  downloadBaseName,
  hashPassword,
  isExpired,
  parseManifest,
  recordingsDir,
  resolveRetention,
  verifyPassword,
  type RoomRecordingPassword,
} from "./recording-archive.js";

const DAY = 24 * 60 * 60 * 1000;

describe("resolveRetention", () => {
  it("defaults to 30 days", () => {
    assert.deepEqual(resolveRetention({}), { ms: 30 * DAY });
  });
  it("reads RECORDING_RETENTION_DAYS, fractions included", () => {
    assert.equal(resolveRetention({ RECORDING_RETENTION_DAYS: "7" }).ms, 7 * DAY);
    assert.equal(resolveRetention({ RECORDING_RETENTION_DAYS: "0.5" }).ms, DAY / 2);
  });
  it("ignores junk and non-positive values with a warning (never deletes everything)", () => {
    for (const v of ["0", "-3", "soon", "Infinity"]) {
      const r = resolveRetention({ RECORDING_RETENTION_DAYS: v });
      assert.equal(r.ms, 30 * DAY, v);
      assert.match(r.warning ?? "", /ignoring RECORDING_RETENTION_DAYS/);
    }
  });
});

describe("recordingsDir", () => {
  it("defaults to <repo>/data/recordings, overridable by RECORDINGS_DIR", () => {
    assert.match(DEFAULT_RECORDINGS_DIR, /\/data\/recordings$/);
    assert.equal(recordingsDir({}), DEFAULT_RECORDINGS_DIR);
    assert.equal(recordingsDir({ RECORDINGS_DIR: " /srv/rec " }), "/srv/rec");
  });
});

describe("hashPassword / verifyPassword", () => {
  it("verifies the right password only, with a fresh salt per hash", async () => {
    const a = await hashPassword("correct horse");
    const b = await hashPassword("correct horse");
    assert.notEqual(a.salt, b.salt);
    assert.notEqual(a.hash, b.hash);
    assert.equal(await verifyPassword("correct horse", a), true);
    assert.equal(await verifyPassword("correct horse", b), true);
    assert.equal(await verifyPassword("correct horsE", a), false);
    assert.equal(await verifyPassword("", a), false);
    assert.ok(!JSON.stringify(a).includes("correct horse"));
  });
  it("handles unicode passwords", async () => {
    const h = await hashPassword("contraseña 🎙️");
    assert.equal(await verifyPassword("contraseña 🎙️", h), true);
    assert.equal(await verifyPassword("contrasena 🎙️", h), false);
  });
});

describe("claimRecordingPassword", () => {
  const room = () => ({ recordingPassword: null as RoomRecordingPassword | null });

  it("refuses to start without a valid password (missing, short, too long, not a string)", () => {
    for (const offered of [undefined, null, "", "abc", "x".repeat(129), 1234, { p: "abcd" }]) {
      const r = room();
      assert.equal(claimRecordingPassword(r, offered, "Ana"), null, JSON.stringify(offered));
      assert.equal(r.recordingPassword, null);
    }
  });

  it("sets the room's password on the first start, exactly as typed (no trimming)", async () => {
    const r = room();
    const pw = claimRecordingPassword(r, " abcd ", "Ana");
    assert.equal(pw?.plain, " abcd ");
    assert.equal(pw?.setBy, "Ana");
    assert.equal(r.recordingPassword, pw);
    assert.equal(await verifyPassword(" abcd ", await pw!.hash), true);
  });

  it("never lets a second starter set a competing password — even simultaneously", async () => {
    const r = room();
    // Two "first" starts in the same tick, with different passwords.
    const first = claimRecordingPassword(r, "first-pass", "Ana");
    const second = claimRecordingPassword(r, "second-pass", "Ben");
    assert.equal(second, first);
    assert.equal(second?.plain, "first-pass");
    assert.equal(second?.setBy, "Ana", "still credited to whoever set it");
    // A later start with no password at all also gets the room's.
    assert.equal(claimRecordingPassword(r, undefined, "Cai"), first);
    assert.equal(await verifyPassword("second-pass", await first!.hash), false);
  });
});

describe("parseManifest", () => {
  const valid = {
    version: 1,
    id: "rec_11111111-1111-1111-1111-111111111111",
    room: "studio",
    startedAt: 1,
    finishedAt: null,
    password: { algo: "scrypt", N: 16384, r: 8, p: 1, salt: "c2FsdA==", hash: "aGFzaA==" },
    captures: [{ peerId: "a", kind: "audio", file: "a.ogg", startedAt: 1 }],
  };
  it("accepts a valid manifest", () => {
    assert.equal(parseManifest(JSON.stringify(valid))?.room, "studio");
  });
  it("rejects malformed JSON, a bad id, a missing password, or a path in `file`", () => {
    assert.equal(parseManifest("{"), null);
    assert.equal(parseManifest(JSON.stringify({ ...valid, id: "../x" })), null);
    assert.equal(parseManifest(JSON.stringify({ ...valid, password: undefined })), null);
    for (const file of ["../a.ogg", "sub/a.ogg", "/etc/passwd", "..", "."]) {
      const bad = { ...valid, captures: [{ ...valid.captures[0], file }] };
      assert.equal(parseManifest(JSON.stringify(bad)), null, file);
    }
  });
});

describe("isExpired", () => {
  it("expires a finished recording at retention, never a running one", () => {
    assert.equal(isExpired({ finishedAt: 0 }, 99, 100), false);
    assert.equal(isExpired({ finishedAt: 0 }, 100, 100), true);
    assert.equal(isExpired({ finishedAt: null }, 1e15, 100), false);
    assert.equal(isExpired({}, 1e15, 100), false);
  });
});

describe("downloadBaseName", () => {
  it("names a download after the room and its UTC start", () => {
    assert.equal(
      downloadBaseName("band-practice", Date.parse("2026-10-29T08:05:00Z")),
      "sonicroom-band-practice-20261029-0805",
    );
  });
});
