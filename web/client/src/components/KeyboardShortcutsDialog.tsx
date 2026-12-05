import { useEffect, useRef } from "react";
import { Keyboard, X } from "lucide-react";
import { altKeyLabel } from "../lib/keys";
import { m } from "../paraglide/messages.js";

interface KeyboardShortcutsDialogProps {
  onClose: () => void;
  // Only list what this room actually offers: V/E are video-room-only and
  // Ctrl+Shift+M is moderated-room-only (shown in both, it would read as a
  // promise the room can't keep).
  isVideo: boolean;
  moderated: boolean;
}

interface Shortcut {
  keys: string;
  action: string;
}

// The "?" cheat sheet: every room shortcut in one modal, for people who don't
// use a screen reader (the screen-reader manual carries the same list, with
// more explanation). Native <dialog> like the app's other modals: inert page
// behind, Escape closes, focus returns to the opener on close.
export function KeyboardShortcutsDialog({
  onClose,
  isVideo,
  moderated,
}: KeyboardShortcutsDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dlg = dialogRef.current;
    if (dlg && !dlg.open) dlg.showModal();
    closeRef.current?.focus();
    return () => {
      dlg?.close();
      opener?.focus();
    };
  }, []);

  const alt = altKeyLabel();
  const room: Shortcut[] = [
    { keys: "M", action: m.shortcut_mute() },
    { keys: "W", action: m.shortcut_speakers() },
    { keys: "A", action: m.shortcut_share() },
    { keys: "F", action: m.shortcut_stream_file() },
    { keys: "D", action: m.shortcut_ducking() },
    { keys: "R", action: m.shortcut_record() },
    { keys: m.shortcut_keys_ctrl_alt_m({ alt }), action: m.shortcut_monitor() },
    ...(isVideo
      ? [
          { keys: "V", action: m.shortcut_video() },
          { keys: "E", action: m.shortcut_fullscreen() },
        ]
      : []),
    ...(moderated ? [{ keys: m.shortcut_keys_ctrl_shift_m(), action: m.shortcut_mute_all() }] : []),
    { keys: m.shortcut_keys_alt_digits({ alt }), action: m.shortcut_readback() },
    { keys: m.shortcut_keys_alt_n({ alt }), action: m.shortcut_notes() },
    { keys: "?", action: m.shortcut_help() },
  ];
  const list: Shortcut[] = [
    { keys: m.shortcut_keys_arrows(), action: m.shortcut_list_move() },
    { keys: m.shortcut_keys_enter(), action: m.shortcut_list_open() },
    { keys: m.shortcut_keys_digits(), action: m.shortcut_list_volume() },
    { keys: m.shortcut_keys_left_of_one(), action: m.shortcut_list_volume_zero() },
    { keys: m.shortcut_keys_ctrl_m(), action: m.shortcut_list_mute_for_me() },
    ...(moderated
      ? [{ keys: m.shortcut_keys_ctrl_shift_m(), action: m.shortcut_list_mute_for_all() }]
      : []),
    { keys: m.shortcut_keys_left_right(), action: m.shortcut_list_slider() },
    { keys: m.shortcut_keys_escape(), action: m.shortcut_list_back() },
  ];

  const section = (id: string, heading: string, rows: Shortcut[]) => (
    <section aria-labelledby={id} className="mb-4">
      <h3 id={id} className="mb-2 text-sm font-semibold text-sonic-200">
        {heading}
      </h3>
      <table className="w-full text-sm">
        <thead className="sr-only">
          <tr>
            <th scope="col">{m.shortcuts_col_keys()}</th>
            <th scope="col">{m.shortcuts_col_action()}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.keys + r.action} className="border-t border-sonic-700">
              <th scope="row" className="whitespace-nowrap py-1.5 pr-3 text-left align-top">
                <kbd className="rounded border border-sonic-600 bg-sonic-700 px-1.5 py-0.5 font-mono text-xs text-sonic-100">
                  {r.keys}
                </kbd>
              </th>
              <td className="py-1.5 text-sonic-300">{r.action}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );

  return (
    <dialog
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="shortcuts-heading"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className="max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-xl border border-sonic-600 bg-sonic-800 p-4 text-sonic-100 shadow-2xl backdrop:bg-black/70"
    >
      <div className="mb-3 flex items-center gap-2">
        <Keyboard className="h-5 w-5 text-sonic-accent" aria-hidden="true" />
        <h2 id="shortcuts-heading" className="text-base font-semibold">
          {m.shortcuts_heading()}
        </h2>
        <button
          ref={closeRef}
          type="button"
          onClick={onClose}
          className="ml-auto flex h-7 w-7 items-center justify-center rounded-full text-sonic-300 hover:bg-sonic-700 hover:text-sonic-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-sonic-accent/60"
          aria-label={m.recording_dialog_close()}
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <p className="mb-4 text-sm text-sonic-400">{m.shortcuts_intro()}</p>
      {section("shortcuts-room", m.shortcuts_room_heading(), room)}
      {section("shortcuts-list", m.shortcuts_list_heading(), list)}
    </dialog>
  );
}
