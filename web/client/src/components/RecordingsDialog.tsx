import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Download, FileArchive, FileAudio, FileVideo, History, X } from "lucide-react";
import {
  RECORDING_PASSWORD_MAX,
  audioMixUrl,
  formatDuration,
  mixUrl,
  retrieveRecordings,
  trackUrl,
  tracksZipUrl,
  type RecordingSummary,
  type RetrieveResult,
} from "../lib/recordings";
import { getLocale } from "../lib/i18n";
import { m } from "../paraglide/messages.js";

interface RecordingsDialogProps {
  onClose: () => void;
  // Prefilled from the lobby's room field, or the room we're in.
  initialRoom?: string;
  // The room's recording password when we know it (in the call). With both
  // prefilled the list loads straight away.
  initialPassword?: string;
  // Who set that password (in the call), shown so nobody uses someone else's
  // password without knowing it — or forgets it ends when everyone leaves.
  passwordSetBy?: string | null;
}

const ERRORS: Record<Exclude<RetrieveResult, { ok: true }>["error"], () => string> = {
  invalid_credentials: () => m.recordings_error_credentials(),
  rate_limited: () => m.recordings_error_rate_limited(),
  invalid_request: () => m.recordings_error_credentials(),
  failed: () => m.recordings_error_failed(),
};

const foundText = (count: number) =>
  count === 1 ? m.recordings_found_one() : m.recordings_found_many({ count });

function formatWhen(ms: number): string {
  return new Intl.DateTimeFormat(getLocale(), { dateStyle: "medium", timeStyle: "short" }).format(
    ms,
  );
}

function formatDay(ms: number): string {
  return new Intl.DateTimeFormat(getLocale(), { dateStyle: "long" }).format(ms);
}

const linkClass =
  "inline-flex items-center gap-1.5 rounded-lg bg-sonic-700 px-2.5 py-1.5 text-sm font-medium text-sonic-100 hover:bg-sonic-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-sonic-accent/60";

// Everything a room recorded, retrieved with its recording password: the whole
// call (video and/or audio), every track in one zip, or any single track. Works
// from the lobby — after everyone has left, a crash, a server restart — and
// from inside the call.
export function RecordingsDialog({
  onClose,
  initialRoom = "",
  initialPassword = "",
  passwordSetBy = null,
}: RecordingsDialogProps) {
  const showCurrentPassword = Boolean(initialPassword && passwordSetBy);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const roomRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLHeadingElement>(null);
  const [room, setRoom] = useState(initialRoom);
  const [password, setPassword] = useState(initialPassword);
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [recordings, setRecordings] = useState<RecordingSummary[] | null>(null);

  const load = useCallback(async (roomName: string, pw: string, focusResults: boolean) => {
    setBusy(true);
    setError("");
    setStatus(m.recordings_loading());
    const res = await retrieveRecordings(roomName.trim().toLowerCase(), pw);
    setBusy(false);
    if (!res.ok) {
      setRecordings(null);
      setStatus("");
      setError(ERRORS[res.error]());
      passwordRef.current?.focus();
      return;
    }
    setRecordings(res.recordings);
    setStatus(foundText(res.recordings.length));
    if (focusResults) requestAnimationFrame(() => resultsRef.current?.focus());
  }, []);

  // Native modal (inert background, focus containment, Escape) + the explicit
  // role/aria-modal every modal here carries; see AudioSourceDialog. Focus the
  // first empty field — or, with both prefilled, load the list at once — and
  // hand it back to whatever opened the dialog once it's closed (the page
  // behind a modal is inert until then).
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dlg = dialogRef.current;
    if (dlg && !dlg.open) dlg.showModal();
    if (initialRoom && initialPassword) {
      void load(initialRoom, initialPassword, true);
    } else if (initialRoom) {
      passwordRef.current?.focus();
    } else {
      roomRef.current?.focus();
    }
    return () => {
      dlg?.close();
      opener?.focus();
    };
    // Mount only: the props are just the starting values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!room.trim()) {
      setError(m.recordings_error_room());
      roomRef.current?.focus();
      return;
    }
    if (!password) {
      setError(m.recordings_error_credentials());
      passwordRef.current?.focus();
      return;
    }
    void load(room, password, true);
  };

  return (
    <dialog
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="recordings-heading"
      aria-describedby={
        showCurrentPassword ? "recordings-help recordings-current-password" : "recordings-help"
      }
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl border border-sonic-600 bg-sonic-800 p-4 text-sonic-100 shadow-2xl backdrop:bg-black/70"
    >
      <div className="mb-3 flex items-center gap-2">
        <History className="h-5 w-5 text-sonic-accent" aria-hidden="true" />
        <h2 id="recordings-heading" className="text-base font-semibold">
          {m.recordings_heading()}
        </h2>
        <button
          type="button"
          onClick={onClose}
          className="ml-auto flex h-7 w-7 items-center justify-center rounded-full text-sonic-300 hover:bg-sonic-700 hover:text-sonic-100"
          aria-label={m.recording_dialog_close()}
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <p id="recordings-help" className="mb-4 text-sm text-sonic-300">
        {m.recordings_help()}
      </p>
      {showCurrentPassword && (
        <p
          id="recordings-current-password"
          className="mb-4 rounded-lg border border-sonic-accent/40 bg-sonic-accent/10 px-3 py-2 text-sm text-sonic-100"
        >
          {m.recordings_current_password({ name: passwordSetBy! })}
        </p>
      )}

      <form onSubmit={submit} noValidate className="space-y-3">
        <div>
          <label
            htmlFor="recordings-room"
            className="mb-1 block text-xs font-medium text-sonic-300"
          >
            {m.recordings_room_label()}
          </label>
          <input
            ref={roomRef}
            id="recordings-room"
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={room}
            maxLength={64}
            onChange={(e) => setRoom(e.target.value)}
            className="w-full rounded-lg border border-sonic-600 bg-sonic-700 px-2.5 py-1.5 text-sm text-sonic-100 focus:border-sonic-accent focus:outline-none"
          />
        </div>
        <div>
          <label
            htmlFor="recordings-password"
            className="mb-1 block text-xs font-medium text-sonic-300"
          >
            {m.recording_password_label()}
          </label>
          <input
            ref={passwordRef}
            id="recordings-password"
            type={show ? "text" : "password"}
            autoComplete="current-password"
            value={password}
            maxLength={RECORDING_PASSWORD_MAX}
            onChange={(e) => setPassword(e.target.value)}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "recordings-error" : undefined}
            className="w-full rounded-lg border border-sonic-600 bg-sonic-700 px-2.5 py-1.5 text-sm text-sonic-100 focus:border-sonic-accent focus:outline-none"
          />
        </div>
        <label className="flex cursor-pointer select-none items-center gap-2 text-sm text-sonic-200">
          <input
            type="checkbox"
            checked={show}
            onChange={(e) => setShow(e.target.checked)}
            className="h-4 w-4 rounded border-sonic-600 bg-sonic-700 accent-sonic-accent"
          />
          {m.recording_password_show()}
        </label>
        <button
          type="submit"
          disabled={busy}
          className="flex w-full items-center justify-center gap-2 rounded-lg bg-sonic-accent px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
        >
          <Download className="h-4 w-4" aria-hidden="true" />
          {m.recordings_submit()}
        </button>
      </form>

      {error && (
        <p id="recordings-error" role="alert" className="mt-3 text-sm text-muted">
          {error}
        </p>
      )}
      <p role="status" className="sr-only">
        {status}
      </p>

      {recordings && (
        <section aria-labelledby="recordings-results" className="mt-5">
          <h3
            id="recordings-results"
            ref={resultsRef}
            tabIndex={-1}
            className="mb-2 text-sm font-semibold text-sonic-100 focus:outline-none"
          >
            {foundText(recordings.length)}
          </h3>
          <ul className="space-y-3">
            {recordings.map((rec) => (
              <RecordingItem key={rec.id} rec={rec} />
            ))}
          </ul>
        </section>
      )}
    </dialog>
  );
}

function RecordingItem({ rec }: { rec: RecordingSummary }) {
  const headingId = `recording-${rec.id}`;
  const when = formatWhen(rec.startedAt);
  const duration = formatDuration(rec.durationMs);
  const nothing = !rec.hasAudio && !rec.hasVideo && rec.tracks.length === 0;
  return (
    <li
      aria-labelledby={headingId}
      className="rounded-lg border border-sonic-600 bg-sonic-900/40 p-3"
    >
      <h4 id={headingId} className="text-sm font-semibold text-sonic-100">
        {m.recordings_item_title({ when, duration })}
      </h4>
      <p className="mb-2 text-xs text-sonic-400">
        {rec.status === "recording"
          ? m.recordings_item_live()
          : rec.expiresAt != null
            ? m.recordings_item_expires({ date: formatDay(rec.expiresAt) })
            : null}
      </p>

      {nothing ? (
        <p className="text-sm text-sonic-300">{m.recordings_item_empty()}</p>
      ) : (
        <>
          <ul className="flex flex-wrap gap-2" aria-label={m.recordings_downloads()}>
            {rec.hasVideo && (
              <li>
                <a
                  href={mixUrl(rec.id)}
                  download
                  aria-describedby={headingId}
                  className={linkClass}
                >
                  <FileVideo className="h-4 w-4" aria-hidden="true" />
                  {m.recordings_download_video()}
                </a>
              </li>
            )}
            {rec.hasAudio && (
              <li>
                <a
                  href={audioMixUrl(rec.id)}
                  download
                  aria-describedby={headingId}
                  className={linkClass}
                >
                  <FileAudio className="h-4 w-4" aria-hidden="true" />
                  {m.recordings_download_audio()}
                </a>
              </li>
            )}
            {rec.tracks.length > 0 && (
              <li>
                <a
                  href={tracksZipUrl(rec.id)}
                  download
                  aria-describedby={headingId}
                  className={linkClass}
                >
                  <FileArchive className="h-4 w-4" aria-hidden="true" />
                  {m.recordings_download_zip()}
                </a>
              </li>
            )}
          </ul>

          {rec.tracks.length > 0 && (
            <details className="mt-2">
              <summary className="cursor-pointer text-sm text-sonic-200">
                {m.recordings_single_tracks()}
              </summary>
              <ul className="mt-2 space-y-1">
                {rec.tracks.map((t) => (
                  <li key={t.index}>
                    <a
                      href={trackUrl(rec.id, t.index)}
                      download
                      aria-describedby={headingId}
                      className="inline-flex items-center gap-1.5 text-sm text-sonic-accent underline-offset-2 hover:underline"
                    >
                      {t.kind === "video" ? (
                        <FileVideo className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <FileAudio className="h-4 w-4" aria-hidden="true" />
                      )}
                      {m.recordings_download_track({ name: t.name })}
                    </a>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </li>
  );
}
