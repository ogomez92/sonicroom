import { useEffect, useRef, useState, type FormEvent } from "react";
import { Circle, KeyRound, X } from "lucide-react";
import { RECORDING_PASSWORD_MAX, RECORDING_PASSWORD_MIN } from "../lib/recordings";
import type { StartRecordingResult } from "../hooks/useMediasoup";
import { m } from "../paraglide/messages.js";

interface RecordingPasswordDialogProps {
  // Starts the room's first recording with this password.
  onStart: (password: string) => Promise<StartRecordingResult>;
  // `notice` is set when the room turned out to have a password already (an
  // earlier start set it at the same moment) — the caller announces it.
  onClose: (outcome?: { started: boolean; notice?: string }) => void;
}

// Asked once per room: the first recording sets the room's recording
// password, and every later recording (by anyone) reuses it. Anyone who has it
// can download the room's recordings later from the Recordings dialog — even
// after everyone has left.
export function RecordingPasswordDialog({ onStart, onClose }: RecordingPasswordDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const repeatRef = useRef<HTMLInputElement>(null);
  const [password, setPassword] = useState("");
  // Typed twice: the field is hidden, and a typo would otherwise only show up
  // later as "no recordings found" for the password everyone thinks it is.
  const [repeat, setRepeat] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Which field the error is about (for aria-invalid and focus).
  const [errorField, setErrorField] = useState<"password" | "repeat">("password");

  // Native modal (inert background, focus containment, Escape) + the explicit
  // role/aria-modal every modal here carries; see AudioSourceDialog. Focus goes
  // back to whatever opened it — only once the modal is closed, since the page
  // behind it is inert until then.
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dlg = dialogRef.current;
    if (dlg && !dlg.open) dlg.showModal();
    inputRef.current?.focus();
    return () => {
      dlg?.close();
      opener?.focus();
    };
  }, []);

  const tooShort = password.length < RECORDING_PASSWORD_MIN;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (tooShort) {
      setErrorField("password");
      setError(m.recording_password_too_short({ min: RECORDING_PASSWORD_MIN }));
      inputRef.current?.focus();
      return;
    }
    if (repeat !== password) {
      setErrorField("repeat");
      setError(m.recording_password_mismatch());
      repeatRef.current?.focus();
      return;
    }
    setBusy(true);
    setError("");
    const res = await onStart(password);
    if (res.ok) {
      const kept = res.passwordInUse != null && res.passwordInUse !== password;
      onClose({
        started: true,
        notice: kept
          ? m.recording_password_already_set({ name: res.passwordSetBy ?? "?" })
          : undefined,
      });
      return;
    }
    setBusy(false);
    setErrorField("password");
    setError(m.announce_recording_failed());
    inputRef.current?.focus();
  };

  return (
    <dialog
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="recording-password-heading"
      aria-describedby="recording-password-help"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className="w-full max-w-md rounded-xl border border-sonic-600 bg-sonic-800 p-4 text-sonic-100 shadow-2xl backdrop:bg-black/70"
    >
      <div className="mb-3 flex items-center gap-2">
        <KeyRound className="h-5 w-5 text-sonic-accent" aria-hidden="true" />
        <h2 id="recording-password-heading" className="text-base font-semibold">
          {m.recording_password_heading()}
        </h2>
        <button
          type="button"
          onClick={() => onClose()}
          className="ml-auto flex h-7 w-7 items-center justify-center rounded-full text-sonic-300 hover:bg-sonic-700 hover:text-sonic-100"
          aria-label={m.recording_dialog_close()}
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <p id="recording-password-help" className="mb-4 text-sm text-sonic-300">
        {m.recording_password_help()}
      </p>

      <form onSubmit={submit} noValidate>
        <label
          htmlFor="recording-password-input"
          className="mb-1 block text-xs font-medium text-sonic-300"
        >
          {m.recording_password_label()}
        </label>
        <input
          ref={inputRef}
          id="recording-password-input"
          type={show ? "text" : "password"}
          autoComplete="new-password"
          value={password}
          maxLength={RECORDING_PASSWORD_MAX}
          onChange={(e) => {
            setPassword(e.target.value);
            setError("");
          }}
          aria-invalid={error && errorField === "password" ? true : undefined}
          aria-describedby={
            error && errorField === "password"
              ? "recording-password-error"
              : "recording-password-rule"
          }
          className="w-full rounded-lg border border-sonic-600 bg-sonic-700 px-2.5 py-1.5 text-sm text-sonic-100 focus:border-sonic-accent focus:outline-none"
        />
        <p id="recording-password-rule" className="mt-1 text-xs text-sonic-400">
          {m.recording_password_rule({ min: RECORDING_PASSWORD_MIN })}
        </p>

        <label
          htmlFor="recording-password-repeat"
          className="mb-1 mt-3 block text-xs font-medium text-sonic-300"
        >
          {m.recording_password_repeat_label()}
        </label>
        <input
          ref={repeatRef}
          id="recording-password-repeat"
          type={show ? "text" : "password"}
          autoComplete="new-password"
          value={repeat}
          maxLength={RECORDING_PASSWORD_MAX}
          onChange={(e) => {
            setRepeat(e.target.value);
            setError("");
          }}
          aria-invalid={error && errorField === "repeat" ? true : undefined}
          aria-describedby={
            error && errorField === "repeat" ? "recording-password-error" : undefined
          }
          className="w-full rounded-lg border border-sonic-600 bg-sonic-700 px-2.5 py-1.5 text-sm text-sonic-100 focus:border-sonic-accent focus:outline-none"
        />

        <label className="mt-3 flex cursor-pointer select-none items-center gap-2 text-sm text-sonic-200">
          <input
            type="checkbox"
            checked={show}
            onChange={(e) => setShow(e.target.checked)}
            className="h-4 w-4 rounded border-sonic-600 bg-sonic-700 accent-sonic-accent"
          />
          {m.recording_password_show()}
        </label>

        {error && (
          <p id="recording-password-error" role="alert" className="mt-3 text-sm text-muted">
            {error}
          </p>
        )}

        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={() => onClose()}
            className="rounded-lg bg-sonic-700 px-3 py-1.5 text-sm font-medium text-sonic-100 hover:bg-sonic-600"
          >
            {m.recording_dialog_cancel()}
          </button>
          <button
            type="submit"
            disabled={busy}
            className="flex items-center gap-1.5 rounded-lg bg-sonic-accent px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
          >
            <Circle className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
            {m.recording_password_start()}
          </button>
        </div>
      </form>
    </dialog>
  );
}
