// The recording dialogs: setting the room's recording password before its first
// recording, and retrieving everything a room recorded with that password.
// (.ts + createElement: the vitest include only picks up *.test.ts.)
import { createElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { RecordingsDialog } from "./RecordingsDialog";
import { RecordingPasswordDialog } from "./RecordingPasswordDialog";
import type { RecordingSummary } from "../lib/recordings";
import { m } from "../paraglide/messages.js";

const realFetch = globalThis.fetch;
let calls: Array<{ url: string; body: unknown }>;
let reply: (body: { room: string; password: string }) => { status: number; json: unknown };

const AUDIO: RecordingSummary = {
  id: "rec_a",
  room: "band",
  status: "finished",
  startedAt: Date.parse("2026-10-29T08:00:00Z"),
  finishedAt: Date.parse("2026-10-29T08:30:00Z"),
  expiresAt: Date.parse("2026-11-28T08:30:00Z"),
  durationMs: 30 * 60_000,
  hasAudio: true,
  hasVideo: false,
  tracks: [
    { index: 0, name: "01-Ana.ogg", kind: "audio" },
    { index: 1, name: "02-Ben.ogg", kind: "audio" },
  ],
};
const VIDEO: RecordingSummary = {
  ...AUDIO,
  id: "rec_v",
  status: "recording",
  finishedAt: null,
  expiresAt: null,
  hasVideo: true,
  tracks: [{ index: 0, name: "01-Ana.mp4", kind: "video" }],
};

// jsdom has <dialog> but not its modal API.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});

beforeEach(() => {
  calls = [];
  reply = () => ({ status: 200, json: { ok: true, recordings: [VIDEO, AUDIO] } });
  globalThis.fetch = vi.fn(async (input: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push({ url: String(input), body });
    const r = reply(body);
    return new Response(JSON.stringify(r.json), { status: r.status });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

const passwordField = () => screen.getByLabelText(m.recording_password_label());
const repeatField = () => screen.getByLabelText(m.recording_password_repeat_label());
// The set-password dialog: type it, then type it again.
const typeNewPassword = (value: string, again = value) => {
  fireEvent.change(passwordField(), { target: { value } });
  fireEvent.change(repeatField(), { target: { value: again } });
};
const roomField = () => screen.getByLabelText(m.recordings_room_label());
const submit = () => fireEvent.click(screen.getByRole("button", { name: m.recordings_submit() }));

describe("RecordingsDialog", () => {
  it("is a labelled modal dialog that starts on the room field from the lobby", () => {
    render(createElement(RecordingsDialog, { onClose: () => {} }));
    const dialog = screen.getByRole("dialog", { name: m.recordings_heading() });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(roomField());
  });

  it("starts on the password when the room is known, and shows nothing until asked", () => {
    render(createElement(RecordingsDialog, { onClose: () => {}, initialRoom: "band" }));
    expect((roomField() as HTMLInputElement).value).toBe("band");
    expect(document.activeElement).toBe(passwordField());
    expect(calls).toHaveLength(0);
  });

  it("retrieves with room + password and offers every download of every recording", async () => {
    render(createElement(RecordingsDialog, { onClose: () => {}, initialRoom: "Band " }));
    fireEvent.change(passwordField(), { target: { value: "band secret" } });
    submit();
    await screen.findByRole("heading", { name: m.recordings_found_many({ count: 2 }) });
    // canonical (lowercase, trimmed) room name; password exactly as typed
    expect(calls).toEqual([
      { url: "/api/recordings/retrieve", body: { room: "band", password: "band secret" } },
    ]);
    // focus moves to the results heading so the list is read next
    await waitFor(() =>
      expect(document.activeElement?.textContent).toBe(m.recordings_found_many({ count: 2 })),
    );

    const items = screen.getAllByRole("listitem").filter((li) => li.className.includes("border"));
    expect(items).toHaveLength(2);
    const [video, audio] = items;

    const hrefs = (el: HTMLElement) =>
      within(el)
        .getAllByRole("link")
        .map((a) => [a.textContent, a.getAttribute("href")]);
    expect(hrefs(video)).toEqual([
      [m.recordings_download_video(), "/api/recordings/rec_v/download"],
      [m.recordings_download_audio(), "/api/recordings/rec_v/download?format=audio"],
      [m.recordings_download_zip(), "/api/recordings/rec_v/tracks"],
      [m.recordings_download_track({ name: "01-Ana.mp4" }), "/api/recordings/rec_v/tracks/0"],
    ]);
    expect(hrefs(audio)).toEqual([
      [m.recordings_download_audio(), "/api/recordings/rec_a/download?format=audio"],
      [m.recordings_download_zip(), "/api/recordings/rec_a/tracks"],
      [m.recordings_download_track({ name: "01-Ana.ogg" }), "/api/recordings/rec_a/tracks/0"],
      [m.recordings_download_track({ name: "02-Ben.ogg" }), "/api/recordings/rec_a/tracks/1"],
    ]);
    // every link names its recording, so "Whole call — audio" is never ambiguous
    for (const a of screen.getAllByRole("link")) {
      expect(a.hasAttribute("download")).toBe(true);
      const describedBy = a.getAttribute("aria-describedby")!;
      expect(document.getElementById(describedBy)?.tagName).toBe("H4");
    }
    expect(within(video).getByText(m.recordings_item_live())).toBeTruthy();
    expect(within(audio).getByText(/30:00/)).toBeTruthy();
  });

  it("loads at once when room and password are both known (in the call)", async () => {
    render(
      createElement(RecordingsDialog, {
        onClose: () => {},
        initialRoom: "band",
        initialPassword: "band secret",
      }),
    );
    await screen.findByRole("heading", { name: m.recordings_found_many({ count: 2 }) });
    expect(calls).toHaveLength(1);
  });

  it("in the call, says whose the current password is and that it ends with the call", async () => {
    render(
      createElement(RecordingsDialog, {
        onClose: () => {},
        initialRoom: "band",
        initialPassword: "coco",
        passwordSetBy: "Ricardo",
      }),
    );
    const note = screen.getByText(m.recordings_current_password({ name: "Ricardo" }));
    const dialog = screen.getByRole("dialog", { name: m.recordings_heading() });
    expect(dialog.getAttribute("aria-describedby")).toContain(note.id);
    await screen.findByRole("heading", { name: m.recordings_found_many({ count: 2 }) });
  });

  it("shows no such note from the lobby", () => {
    render(createElement(RecordingsDialog, { onClose: () => {}, initialRoom: "band" }));
    expect(document.getElementById("recordings-current-password")).toBeNull();
  });

  it("says so (alert) and refocuses the password on a wrong password", async () => {
    reply = () => ({ status: 401, json: { ok: false, error: "invalid_credentials" } });
    render(createElement(RecordingsDialog, { onClose: () => {}, initialRoom: "band" }));
    fireEvent.change(passwordField(), { target: { value: "nope nope" } });
    submit();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(m.recordings_error_credentials());
    expect(passwordField().getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(passwordField());
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("explains the rate limit and a network failure", async () => {
    reply = () => ({ status: 429, json: { ok: false, error: "rate_limited" } });
    render(createElement(RecordingsDialog, { onClose: () => {}, initialRoom: "band" }));
    fireEvent.change(passwordField(), { target: { value: "guess" } });
    submit();
    expect((await screen.findByRole("alert")).textContent).toBe(m.recordings_error_rate_limited());

    globalThis.fetch = vi.fn(async () => {
      throw new TypeError("offline");
    }) as unknown as typeof fetch;
    submit();
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(m.recordings_error_failed()),
    );
  });

  it("asks for the room name before sending anything", () => {
    render(createElement(RecordingsDialog, { onClose: () => {} }));
    fireEvent.change(passwordField(), { target: { value: "band secret" } });
    submit();
    expect(screen.getByRole("alert").textContent).toBe(m.recordings_error_room());
    expect(document.activeElement).toBe(roomField());
    expect(calls).toHaveLength(0);
  });

  it("can reveal the password, and closes from its button", () => {
    const onClose = vi.fn();
    render(createElement(RecordingsDialog, { onClose, initialRoom: "band" }));
    expect(passwordField().getAttribute("type")).toBe("password");
    fireEvent.click(screen.getByLabelText(m.recording_password_show()));
    expect(passwordField().getAttribute("type")).toBe("text");
    fireEvent.click(screen.getByRole("button", { name: m.recording_dialog_close() }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("RecordingPasswordDialog", () => {
  it("is a labelled modal that focuses the password field", () => {
    render(createElement(RecordingPasswordDialog, { onStart: vi.fn(), onClose: vi.fn() }));
    const dialog = screen.getByRole("dialog", { name: m.recording_password_heading() });
    expect(dialog.getAttribute("aria-describedby")).toBe("recording-password-help");
    expect(document.activeElement).toBe(passwordField());
  });

  it("refuses a too-short password without starting", () => {
    const onStart = vi.fn();
    render(createElement(RecordingPasswordDialog, { onStart, onClose: vi.fn() }));
    fireEvent.change(passwordField(), { target: { value: "abc" } });
    fireEvent.click(screen.getByRole("button", { name: m.recording_password_start() }));
    expect(onStart).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toBe(m.recording_password_too_short({ min: 4 }));
    expect(passwordField().getAttribute("aria-invalid")).toBe("true");
  });

  it("starts with the typed password and closes", async () => {
    const onStart = vi.fn(async () => ({ ok: true as const, passwordInUse: "abcd 1234" }));
    const onClose = vi.fn();
    render(createElement(RecordingPasswordDialog, { onStart, onClose }));
    typeNewPassword("abcd 1234");
    fireEvent.click(screen.getByRole("button", { name: m.recording_password_start() }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onStart).toHaveBeenCalledWith("abcd 1234");
    expect(onClose).toHaveBeenCalledWith({ started: true, notice: undefined });
  });

  it("tells the user when the room already had a different password", async () => {
    const onStart = vi.fn(async () => ({
      ok: true as const,
      passwordInUse: "someone else's",
      passwordSetBy: "Ricardo",
    }));
    const onClose = vi.fn();
    render(createElement(RecordingPasswordDialog, { onStart, onClose }));
    typeNewPassword("my password");
    fireEvent.click(screen.getByRole("button", { name: m.recording_password_start() }));
    await waitFor(() =>
      expect(onClose).toHaveBeenCalledWith({
        started: true,
        notice: m.recording_password_already_set({ name: "Ricardo" }),
      }),
    );
  });

  it("stays open with an error when the start fails", async () => {
    const onStart = vi.fn(async () => ({ ok: false as const, error: "failed" as const }));
    const onClose = vi.fn();
    render(createElement(RecordingPasswordDialog, { onStart, onClose }));
    typeNewPassword("abcd");
    fireEvent.click(screen.getByRole("button", { name: m.recording_password_start() }));
    expect((await screen.findByRole("alert")).textContent).toBe(m.announce_recording_failed());
    expect(onClose).not.toHaveBeenCalled();
  });

  it("refuses a password typed differently the second time (the typo that hid a recording)", () => {
    const onStart = vi.fn();
    render(createElement(RecordingPasswordDialog, { onStart, onClose: vi.fn() }));
    typeNewPassword("sonic_cracks", "sonic_craks");
    fireEvent.click(screen.getByRole("button", { name: m.recording_password_start() }));
    expect(onStart).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toBe(m.recording_password_mismatch());
    expect(repeatField().getAttribute("aria-invalid")).toBe("true");
    expect(passwordField().getAttribute("aria-invalid")).toBeNull();
    expect(document.activeElement).toBe(repeatField());
    // Fixing it clears the error.
    fireEvent.change(repeatField(), { target: { value: "sonic_cracks" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says the password ends when everyone leaves", () => {
    render(createElement(RecordingPasswordDialog, { onStart: vi.fn(), onClose: vi.fn() }));
    expect(document.getElementById("recording-password-help")?.textContent).toBe(
      m.recording_password_help(),
    );
  });

  it("cancels without starting", () => {
    const onStart = vi.fn();
    const onClose = vi.fn();
    render(createElement(RecordingPasswordDialog, { onStart, onClose }));
    fireEvent.click(screen.getByRole("button", { name: m.recording_dialog_cancel() }));
    expect(onClose).toHaveBeenCalledWith();
    expect(onStart).not.toHaveBeenCalled();
  });
});
