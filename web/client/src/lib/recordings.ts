import { apiUrl } from "./runtime-config";

// Retrieving a room's recordings with its recording password — from the
// lobby (everyone already left, a browser crashed…) or from inside the call.
// Mirrors server/src/recording-routes.ts.

export const RECORDING_PASSWORD_MIN = 4;
export const RECORDING_PASSWORD_MAX = 128;

export interface RecordingTrack {
  index: number;
  name: string;
  kind: "audio" | "video";
}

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
  tracks: RecordingTrack[];
}

export type RetrieveResult =
  | { ok: true; recordings: RecordingSummary[] }
  | { ok: false; error: "invalid_credentials" | "rate_limited" | "invalid_request" | "failed" };

export async function retrieveRecordings(room: string, password: string): Promise<RetrieveResult> {
  let res: Response;
  try {
    res = await fetch(apiUrl("/api/recordings/retrieve"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ room, password }),
    });
  } catch {
    return { ok: false, error: "failed" };
  }
  if (res.ok) {
    const body = (await res.json().catch(() => null)) as { recordings?: RecordingSummary[] } | null;
    return Array.isArray(body?.recordings)
      ? { ok: true, recordings: body.recordings }
      : { ok: false, error: "failed" };
  }
  if (res.status === 401) return { ok: false, error: "invalid_credentials" };
  if (res.status === 429) return { ok: false, error: "rate_limited" };
  if (res.status === 400) return { ok: false, error: "invalid_request" };
  return { ok: false, error: "failed" };
}

const base = (id: string) => `/api/recordings/${encodeURIComponent(id)}`;

// Whole call: the MP4 grid for a recording with picture, else the audio mix.
export const mixUrl = (id: string) => apiUrl(`${base(id)}/download`);
// Just the sound of the whole call (the same file as mixUrl for audio rooms).
export const audioMixUrl = (id: string) => apiUrl(`${base(id)}/download?format=audio`);
export const tracksZipUrl = (id: string) => apiUrl(`${base(id)}/tracks`);
export const trackUrl = (id: string, index: number) => apiUrl(`${base(id)}/tracks/${index}`);

// "1:05:09" / "4:07" — for the recording list.
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h ? String(m).padStart(2, "0") : String(m);
  return `${h ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
}
