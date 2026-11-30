import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

// Recordings outlive the room that made them: the captures and a small JSON
// manifest are kept under RECORDINGS_DIR for RECORDING_RETENTION_DAYS after
// they finish, and anyone holding the room's RECORDING PASSWORD can list and
// download them again (everyone left, a browser crashed, the server restarted
// mid-call…). This module is the pure half of that: password hashing, the
// manifest format, and the retention/location config. RecordingManager owns
// the files.

const here = path.dirname(fileURLToPath(import.meta.url));
// <repo>/data/recordings — resolved from this file, not cwd (like reservations).
// Under systemd `data/` is the ONE writable path in the tree, and /tmp is
// private to the unit (wiped on every restart), so recordings must live here.
export const DEFAULT_RECORDINGS_DIR = path.resolve(here, "../../data/recordings");

export function recordingsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.RECORDINGS_DIR?.trim() || DEFAULT_RECORDINGS_DIR;
}

export const DEFAULT_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

// How long a FINISHED recording is kept. Junk / non-positive values fall back
// to the default with a warning rather than deleting everything at once.
export function resolveRetention(env: NodeJS.ProcessEnv = process.env): {
  ms: number;
  warning?: string;
} {
  const raw = env.RECORDING_RETENTION_DAYS?.trim();
  if (!raw) return { ms: DEFAULT_RETENTION_DAYS * DAY_MS };
  const days = Number(raw);
  if (!Number.isFinite(days) || days <= 0) {
    return {
      ms: DEFAULT_RETENTION_DAYS * DAY_MS,
      warning: `[recording] ignoring RECORDING_RETENTION_DAYS=${raw}; keeping ${DEFAULT_RETENTION_DAYS} days`,
    };
  }
  return { ms: days * DAY_MS };
}

// --- Recording password ----------------------------------------------------

export const RECORDING_PASSWORD_MIN = 4;
export const RECORDING_PASSWORD_MAX = 128;

// Not trimmed: a password is exactly what was typed.
export const recordingPasswordSchema = z
  .string()
  .min(RECORDING_PASSWORD_MIN)
  .max(RECORDING_PASSWORD_MAX);

// scrypt at rest. The password is short and human-chosen (unlike the 192-bit
// reservation keys), so it needs a slow, salted hash; the retrieve endpoint is
// also rate-limited per IP.
const SCRYPT = { N: 16384, r: 8, p: 1, keyLen: 32 } as const;

export const passwordHashSchema = z.object({
  algo: z.literal("scrypt"),
  N: z.number().int().positive(),
  r: z.number().int().positive(),
  p: z.number().int().positive(),
  salt: z.string().min(1),
  hash: z.string().min(1),
});
export type PasswordHash = z.infer<typeof passwordHashSchema>;

function scrypt(password: string, salt: Buffer, keyLen: number, opts: ScryptOptions) {
  return new Promise<Buffer>((resolve, reject) =>
    scryptCb(password, salt, keyLen, opts, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export async function hashPassword(password: string): Promise<PasswordHash> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT.keyLen, SCRYPT);
  return {
    algo: "scrypt",
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    salt: salt.toString("base64"),
    hash: key.toString("base64"),
  };
}

export async function verifyPassword(password: string, stored: PasswordHash): Promise<boolean> {
  const expected = Buffer.from(stored.hash, "base64");
  const key = await scrypt(password, Buffer.from(stored.salt, "base64"), expected.length, {
    N: stored.N,
    r: stored.r,
    p: stored.p,
  });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

// A live room's recording password: the plain text (kept in memory only, for
// the peers allowed to record), its hash (claimed as a promise, so it is set
// synchronously), and who set it — so someone whose recording inherits it is
// told whose password it is.
export interface RoomRecordingPassword {
  plain: string;
  hash: Promise<PasswordHash>;
  setBy: string;
}

// The password a recording of this room must use. The first start sets it
// from `offered`; every later start gets the same one back and `offered` is
// ignored — a room never holds two passwords, and two simultaneous first
// starts agree on whichever claimed it first (this runs synchronously, so
// nothing can interleave). null when the room has none yet and `offered`
// isn't a valid password.
export function claimRecordingPassword(
  room: { recordingPassword: RoomRecordingPassword | null },
  offered: unknown,
  setBy: string,
): RoomRecordingPassword | null {
  if (room.recordingPassword) return room.recordingPassword;
  const parsed = recordingPasswordSchema.safeParse(offered);
  if (!parsed.success) return null;
  room.recordingPassword = { plain: parsed.data, hash: hashPassword(parsed.data), setBy };
  return room.recordingPassword;
}

// Spend the same time as a real check when there is nothing to check against,
// so "no recordings in that room" can't be told apart from "wrong password".
let dummyHash: Promise<PasswordHash> | null = null;
export async function burnPasswordCheck(password: string): Promise<void> {
  dummyHash ??= hashPassword("sonicroom-no-such-recording");
  await verifyPassword(password, await dummyHash);
}

// --- Manifest ----------------------------------------------------------------

export const MANIFEST_FILE = "recording.json";

// One capture segment on disk. `file` is a bare name inside the recording's own
// directory — a manifest can never point a download at another path.
const captureSchema = z.object({
  peerId: z.string(),
  label: z.string().optional(),
  source: z.string().optional(),
  kind: z.enum(["audio", "video"]),
  file: z
    .string()
    .min(1)
    .refine((f) => path.basename(f) === f && f !== "." && f !== "..", "bare file name"),
  startedAt: z.number(),
});
export type CaptureRecord = z.infer<typeof captureSchema>;

export const manifestSchema = z.object({
  version: z.literal(1),
  id: z.string().regex(/^rec_[0-9a-f-]{36}$/),
  room: z.string().min(1),
  startedAt: z.number(),
  // null while the recording runs — and on disk after a crash mid-recording.
  finishedAt: z.number().nullable(),
  password: passwordHashSchema,
  captures: z.array(captureSchema),
});
export type RecordingManifest = z.infer<typeof manifestSchema>;

export function parseManifest(json: string): RecordingManifest | null {
  try {
    const parsed = manifestSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// A finished recording expires `retentionMs` after it finished. One that is
// still running never expires.
export function isExpired(
  rec: { finishedAt?: number | null },
  now: number,
  retentionMs: number,
): boolean {
  return rec.finishedAt != null && now - rec.finishedAt >= retentionMs;
}

// What the retrieve dialog lists for one recording.
export interface RecordingSummary {
  id: string;
  room: string;
  status: "recording" | "finished";
  startedAt: number;
  finishedAt: number | null;
  expiresAt: number | null;
  durationMs: number;
  hasAudio: boolean;
  hasVideo: boolean;
  tracks: Array<{ index: number; name: string; kind: "audio" | "video" }>;
}

// ASCII-only base for download file names: sonicroom-<room>-<UTC stamp>.
export function downloadBaseName(room: string, startedAt: number): string {
  const safeRoom = room.replace(/[^a-z0-9_-]+/gi, "_").slice(0, 64) || "room";
  const stamp = new Date(startedAt)
    .toISOString()
    .slice(0, 16)
    .replace(/[-:]/g, "")
    .replace("T", "-");
  return `sonicroom-${safeRoom}-${stamp}`;
}
