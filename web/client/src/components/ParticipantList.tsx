import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import {
  Mic,
  MicOff,
  Volume2,
  VolumeX,
  Music,
  UserX,
  Ban,
  CircleStop,
  ChevronRight,
  ChevronLeft,
  Video,
  MonitorUp,
  ScanEye,
  Pin,
  PinOff,
  ShieldCheck,
  ShieldOff,
  MicOff as MicOffIcon,
  Headphones,
} from "lucide-react";
import { isPinned, type PeerState, type PinnedVideo } from "../stores/room";
import { m } from "../paraglide/messages.js";

interface ParticipantListProps {
  // The local user, synthesized as a PeerState (peerId === localPeerId).
  selfPeer: PeerState;
  // Everyone (and every stream) else, straight from the store's peers map.
  peerList: PeerState[];
  // Whether we have a mic (drives the self row's only option: mic level).
  hasMic: boolean;
  micGain: number;
  onMicGainChange?: (gain: number) => void;
  // Self-monitor (hear our own processed mic). Offered on the self row while we
  // have a mic.
  selfMonitor?: boolean;
  onSelfMonitorChange?: (on: boolean) => void;
  onVolumeChange: (peerId: string, volume: number) => void;
  onLocalMuteChange: (peerId: string, muted: boolean) => void;
  // Vote-to-kick is offered (public room with 3+ votable people). Per-peer
  // gating still excludes streams (isMusic) and ourself.
  kickEnabled: boolean;
  onToggleKick: (peerId: string) => void;
  // Remove a music caster (Ecobox) outright — offered on caster rows in ANY
  // room (public or private), independent of vote-to-kick.
  onKickCaster: (peerId: string) => void;
  // Stop a peer's share/file/extra-mic media stream (the tile's key IS the
  // producerId) — offered on those media tiles in any room, anti-troll. Stops the
  // stream, not the person.
  onStopStream: (producerId: string) => void;
  // Transient, listener-only announcements (per CLAUDE.md: NOT announceEvent).
  announce: (message: string) => void;
  // peerId → rank (1-based) for the most recent talkers, shown as a transient
  // numbered badge on the tile (set by the W shortcut / button, auto-cleared).
  speakerBadges: Record<string, number>;
  // VIDEO rooms only (undefined in audio rooms, so nothing video-related is
  // offered): have Claude describe a snapshot of this peer's camera / screen
  // (or our own camera). Offered as options in the participant's menu.
  onDescribeVideo?: (peerId: string, source: "camera" | "screen") => void;
  // VIDEO rooms only: pin one camera/screen to fill the video stage. Local view
  // choice, never signaled. `pinnedVideo` is the store's current pin (needed
  // both to flip the option to "Unpin" and to KEEP offering it while the pinned
  // camera is momentarily off — otherwise a pin could become unremovable).
  pinnedVideo?: PinnedVideo | null;
  onTogglePinVideo?: (peerId: string, source: "camera" | "screen") => void;
  // How tall the list may grow before it scrolls itself. A video room passes a
  // smaller cap so the pictures keep the majority of the window; audio rooms
  // (where the list IS the UI) keep the roomy default.
  maxHeightClass?: string;
  // MODERATED rooms only (all false/undefined in an ordinary room, so nothing
  // admin-related is offered there): whether WE are an admin (admin-on-admin
  // actions), and per the room's policy whether we may remove people directly
  // (no vote), mute one participant for everyone, and name/revoke co-admins.
  moderated?: boolean;
  isAdmin?: boolean;
  kickDirect?: boolean;
  onKickDirect?: (peerId: string) => void;
  canMutePeer?: boolean;
  onMutePeer?: (peerId: string) => void;
  canSetAdmin?: boolean;
  onSetAdmin?: (peerId: string, admin: boolean) => void;
}

function getInitials(name: string): string {
  return name
    .split(/\s+/)
    .map((w) => w[0])
    .join("")
    .toUpperCase()
    .slice(0, 2);
}

// Number-row quick levels: 1..9 → 10..90 %, 0 → 100 %, and the key left of 1
// (º on a Spanish keyboard, ` on a US one, ² on AZERTY — all `Backquote`) → 0 %.
// Matched on the PHYSICAL key so it works on every layout (AZERTY digits need
// Shift to produce a digit character).
export function quickLevelForKey(code: string): number | null {
  if (code === "Backquote") return 0;
  const digit = /^(?:Digit|Numpad)([0-9])$/.exec(code)?.[1];
  if (digit == null) return null;
  return digit === "0" ? 1 : Number(digit) / 10;
}

// Everything the per-person quick keys need — shared by the participant list
// (acting on the highlighted row) and that person's options view.
interface QuickKeyContext {
  peer: PeerState;
  isSelf: boolean;
  hasMic: boolean;
  onMicGainChange?: (gain: number) => void;
  onVolumeChange: (peerId: string, volume: number) => void;
  onLocalMuteChange: (peerId: string, muted: boolean) => void;
  moderated: boolean;
  isAdmin: boolean;
  canMutePeer: boolean;
  onMutePeer?: (peerId: string) => void;
  announce: (message: string) => void;
}

/**
 * Per-person shortcuts on the participant list (and inside a person's options):
 *  - 1..9 / 0 / the key left of 1: that person's volume to 10..90 / 100 / 0 %
 *    (our own row: the mic level).
 *  - Ctrl+M: mute / unmute that person for me.
 *  - Ctrl+Shift+M: mute that person for everyone (moderated rooms, if allowed).
 *    Handled HERE, and stopped, so the window-level Ctrl+Shift+M ("mute
 *    everyone") doesn't fire too while a person is selected.
 * Returns true when the key was consumed.
 */
function handleQuickKey(e: KeyboardEvent<HTMLElement>, ctx: QuickKeyContext): boolean {
  const { peer, isSelf, announce } = ctx;
  const name = peer.displayName;
  if (e.altKey || e.metaKey) return false;

  if (e.ctrlKey && e.code === "KeyM") {
    e.preventDefault();
    e.stopPropagation();
    if (e.shiftKey) {
      const target = !isSelf && !peer.isMusic && !peer.isMicStream;
      if (
        !ctx.moderated ||
        !ctx.canMutePeer ||
        !ctx.onMutePeer ||
        !target ||
        (peer.isAdmin && !ctx.isAdmin)
      ) {
        announce(m.announce_not_allowed());
      } else if (peer.isMuted) {
        announce(m.announce_already_muted({ name }));
      } else {
        ctx.onMutePeer(peer.peerId);
      }
      return true;
    }
    if (isSelf) return true; // nothing to mute "for me" on our own row
    const next = !peer.localMuted;
    ctx.onLocalMuteChange(peer.peerId, next);
    announce(next ? m.announce_local_muted({ name }) : m.announce_local_unmuted({ name }));
    return true;
  }

  if (e.ctrlKey) return false;
  const level = quickLevelForKey(e.code);
  if (level == null) return false;
  e.preventDefault();
  e.stopPropagation();
  if (isSelf) {
    if (!ctx.hasMic || !ctx.onMicGainChange) return true;
    ctx.onMicGainChange(level);
    announce(
      m.participants_level_value({ label: m.card_your_mic_level(), percent: toPercent(level) }),
    );
  } else {
    ctx.onVolumeChange(peer.peerId, level);
    announce(
      m.participants_level_value({
        label: m.card_volume_for({ name }),
        percent: toPercent(level),
      }),
    );
  }
  return true;
}

/**
 * Two-level, keyboard-navigable participants UI (replaces the old per-card grid
 * of inline volume + kick controls):
 *
 *  - Level 1 — a listbox of everyone (self first). Arrow up/down + Home/End move
 *    the active row; Enter/Space drills into that participant's options.
 *  - Level 2 — that participant's options REPLACE the list (drill-down): another
 *    listbox of role="option" items (see ParticipantOptions).
 *
 * Both levels are aria-activedescendant listboxes, matching the app's existing
 * lists (Chat / AudioSourceDialog / Lobby).
 */
export function ParticipantList({
  selfPeer,
  peerList,
  hasMic,
  micGain,
  onMicGainChange,
  selfMonitor = false,
  onSelfMonitorChange,
  onVolumeChange,
  onLocalMuteChange,
  kickEnabled,
  onToggleKick,
  onKickCaster,
  onStopStream,
  announce,
  speakerBadges,
  onDescribeVideo,
  pinnedVideo = null,
  onTogglePinVideo,
  maxHeightClass = "max-h-[70vh]",
  moderated = false,
  isAdmin = false,
  kickDirect = false,
  onKickDirect,
  canMutePeer = false,
  onMutePeer,
  canSetAdmin = false,
  onSetAdmin,
}: ParticipantListProps) {
  const rows = useMemo(() => [selfPeer, ...peerList], [selfPeer, peerList]);
  const isSelf = (peerId: string) => peerId === selfPeer.peerId;

  // Level-1 active option (roving via aria-activedescendant). -1 = none yet.
  const [activeIdx, setActiveIdx] = useState(-1);
  // Level-2 drill-down target, keyed by peerId (NOT index) so a peer/stream
  // leaving while their options are open is detectable.
  const [openPeerId, setOpenPeerId] = useState<string | null>(null);

  const listRef = useRef<HTMLUListElement>(null);
  const optionRefs = useRef<Map<string, HTMLLIElement>>(new Map());
  // Set when leaving Level 2 so we know to pull focus back to the listbox.
  const restoreFocusRef = useRef(false);

  const openPeer = openPeerId != null ? (rows.find((r) => r.peerId === openPeerId) ?? null) : null;
  const openPeerMissing = openPeerId != null && openPeer == null;

  // Keep the active option in bounds as the room grows/shrinks.
  useEffect(() => {
    setActiveIdx((i) => (i < 0 ? -1 : Math.min(i, rows.length - 1)));
  }, [rows.length]);

  // Keep the active row visible while navigating.
  useEffect(() => {
    if (activeIdx >= 0 && rows[activeIdx]) {
      optionRefs.current.get(rows[activeIdx].peerId)?.scrollIntoView({ block: "nearest" });
    }
  }, [activeIdx, rows]);

  // The open participant left (or their stream ended): drill back out.
  useEffect(() => {
    if (openPeerMissing) {
      restoreFocusRef.current = true;
      setOpenPeerId(null);
    }
  }, [openPeerMissing]);

  // Restore focus to the listbox after the options view closes.
  useEffect(() => {
    if (openPeerId == null && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      listRef.current?.focus();
    }
  }, [openPeerId]);

  const closeOptions = () => {
    restoreFocusRef.current = true;
    setOpenPeerId(null);
  };

  const rowAriaLabel = (peer: PeerState): string => {
    const self = isSelf(peer.peerId);
    const textOnly = self && !hasMic;
    let label = peer.displayName;
    if (self) label += ` (${m.card_you()})`;
    if (peer.isAdmin) label += `, ${m.card_admin_fragment()}`;
    if (textOnly) label += `, ${m.card_text_only()}`;
    else if (peer.isMuted) label += `, ${m.card_muted_fragment()}`;
    if (peer.isSpeaking) label += `, ${m.card_speaking_fragment()}`;
    if (self && selfMonitor && hasMic) label += `, ${m.participants_monitoring_fragment()}`;
    // Video-room status (false everywhere in an audio room).
    if (peer.hasVideo) label += `, ${m.participants_sharing_video()}`;
    if (peer.hasScreen) label += `, ${m.participants_sharing_screen()}`;
    if (
      isPinned(pinnedVideo, peer.peerId, "camera") ||
      isPinned(pinnedVideo, peer.peerId, "screen")
    ) {
      label += `, ${m.video_pinned_fragment()}`;
    }
    if (peer.localMuted) label += `, ${m.participants_muted_fragment()}`;
    if (kickEnabled && !peer.isMusic && !peer.isMicStream && !self && peer.kickVotes > 0) {
      label += `, ${peer.kickVotes === 1 ? m.card_votes_one() : m.card_votes_many({ count: peer.kickVotes })}`;
    }
    // Affordance hint last, so the name/status is heard first.
    label += `, ${m.participants_open_hint()}`;
    return label;
  };

  const quickCtx = (peer: PeerState): QuickKeyContext => ({
    peer,
    isSelf: isSelf(peer.peerId),
    hasMic,
    onMicGainChange,
    onVolumeChange,
    onLocalMuteChange,
    moderated,
    isAdmin,
    canMutePeer,
    onMutePeer,
    announce,
  });

  const onListKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    if (rows.length === 0) return;
    const last = rows.length - 1;
    const current = activeIdx >= 0 ? rows[activeIdx] : undefined;
    if (current && handleQuickKey(e, quickCtx(current))) return;
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        setActiveIdx((i) => Math.min((i < 0 ? -1 : i) + 1, last));
        break;
      case "ArrowUp":
        e.preventDefault();
        setActiveIdx((i) => Math.max((i < 0 ? rows.length : i) - 1, 0));
        break;
      case "Home":
        e.preventDefault();
        setActiveIdx(0);
        break;
      case "End":
        e.preventDefault();
        setActiveIdx(last);
        break;
      case "Enter":
      case " ":
        e.preventDefault();
        if (activeIdx >= 0 && rows[activeIdx]) setOpenPeerId(rows[activeIdx].peerId);
        break;
    }
  };

  const openRow = (i: number) => {
    setActiveIdx(i);
    setOpenPeerId(rows[i].peerId);
  };

  if (openPeer) {
    return (
      <ParticipantOptions
        peer={openPeer}
        isSelf={isSelf(openPeer.peerId)}
        hasMic={hasMic}
        micGain={micGain}
        onMicGainChange={onMicGainChange}
        selfMonitor={selfMonitor}
        onSelfMonitorChange={onSelfMonitorChange}
        quickKeys={quickCtx(openPeer)}
        onVolumeChange={onVolumeChange}
        onLocalMuteChange={onLocalMuteChange}
        showKick={
          kickEnabled &&
          !openPeer.isMusic &&
          !openPeer.isMicStream &&
          !isSelf(openPeer.peerId) &&
          // Moderated room: admins are never a vote's target.
          !(moderated && openPeer.isAdmin)
        }
        onToggleKick={onToggleKick}
        // Moderated room. A human row only (never a caster/stream tile, never
        // ourself); an admin may only be acted on by another admin.
        showKickDirect={
          kickDirect &&
          !openPeer.isMusic &&
          !openPeer.isMicStream &&
          !isSelf(openPeer.peerId) &&
          (!openPeer.isAdmin || isAdmin)
        }
        onKickDirect={onKickDirect}
        showMuteForAll={
          canMutePeer &&
          !openPeer.isMusic &&
          !openPeer.isMicStream &&
          !isSelf(openPeer.peerId) &&
          !openPeer.isMuted &&
          (!openPeer.isAdmin || isAdmin)
        }
        onMutePeer={onMutePeer}
        showSetAdmin={
          canSetAdmin && !openPeer.isMusic && !openPeer.isMicStream && !isSelf(openPeer.peerId)
        }
        onSetAdmin={onSetAdmin}
        showKickCaster={openPeer.isCaster}
        onKickCaster={onKickCaster}
        // Any per-stream media tile — a share/file (isMusic, but not the caster) or
        // an extra mic (isMicStream; people stream music through a virtual cable).
        // The tile's key is the producerId the stop targets.
        showStopStream={(openPeer.isMusic && !openPeer.isCaster) || openPeer.isMicStream}
        onStopStream={onStopStream}
        onDescribeVideo={onDescribeVideo}
        pinnedVideo={pinnedVideo}
        onTogglePinVideo={onTogglePinVideo}
        announce={announce}
        onClose={closeOptions}
      />
    );
  }

  const activeId =
    activeIdx >= 0 && rows[activeIdx] ? `participant-opt-${rows[activeIdx].peerId}` : undefined;

  return (
    <ul
      ref={listRef}
      role="listbox"
      tabIndex={0}
      aria-label={m.room_participants_label()}
      aria-activedescendant={activeId}
      onKeyDown={onListKeyDown}
      onFocus={() => setActiveIdx((i) => (i < 0 && rows.length ? 0 : i))}
      className={`${maxHeightClass} w-full max-w-md space-y-1 overflow-y-auto rounded-xl border border-sonic-700 bg-sonic-800/40 p-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-sonic-accent/60`}
    >
      {rows.map((peer, i) => {
        const self = isSelf(peer.peerId);
        const textOnly = self && !hasMic;
        const flaggedForKick =
          kickEnabled && !peer.isMusic && !peer.isMicStream && !self && peer.kickVotes > 0;
        // Transient recent-talker rank (1, 2, 3) from the W readout, if any.
        const speakerRank = speakerBadges[peer.peerId];
        return (
          <li
            key={peer.peerId}
            id={`participant-opt-${peer.peerId}`}
            role="option"
            aria-selected={i === activeIdx}
            aria-label={rowAriaLabel(peer)}
            ref={(el) => {
              if (el) optionRefs.current.set(peer.peerId, el);
              else optionRefs.current.delete(peer.peerId);
            }}
            onClick={() => openRow(i)}
            className={`flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 transition-colors ${
              i === activeIdx
                ? "border-sonic-accent bg-sonic-accent/15"
                : flaggedForKick
                  ? "border-red-500/50 hover:border-red-500/70"
                  : "border-transparent hover:bg-sonic-700/60"
            }`}
          >
            {/* Avatar */}
            <div
              aria-hidden="true"
              className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                peer.isMusic || peer.isMicStream
                  ? "border-2 border-sonic-accent bg-sonic-accent/20 text-sonic-accent"
                  : peer.isSpeaking
                    ? "speaking-ring border-2 border-speaking bg-speaking/20 text-speaking"
                    : "border-2 border-sonic-500 bg-sonic-700 text-sonic-200"
              }`}
            >
              {peer.isMusic ? (
                <Music className="h-4 w-4" />
              ) : peer.isMicStream ? (
                <Mic className="h-4 w-4" />
              ) : (
                getInitials(peer.displayName)
              )}
              {/* Recent-talker rank badge — visual only; the SR path is the
                  spoken readout (announce_speakers_list). */}
              {speakerRank != null && (
                <span className="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full bg-sonic-accent text-[10px] font-bold text-white ring-2 ring-sonic-800">
                  {speakerRank}
                </span>
              )}
            </div>

            {/* Name + badges */}
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-sm font-medium text-sonic-100">
                {peer.displayName}
                {self && (
                  <span className="ml-1.5 rounded bg-sonic-accent/20 px-1.5 py-0.5 text-xs text-sonic-accent">
                    {m.card_you()}
                  </span>
                )}
                {/* Moderated room: admin badge (the aria-label says it too). */}
                {peer.isAdmin && (
                  <ShieldCheck
                    className="ml-1.5 inline h-3.5 w-3.5 align-text-bottom text-amber-300"
                    aria-hidden="true"
                  />
                )}
              </span>
              {self && selfMonitor && hasMic && (
                <span className="truncate text-xs text-sonic-accent">
                  {m.participants_monitoring_fragment()}
                </span>
              )}
              {(peer.localMuted || flaggedForKick) && (
                <span className="truncate text-xs text-sonic-400">
                  {peer.localMuted && m.participants_muted_fragment()}
                  {peer.localMuted && flaggedForKick && " · "}
                  {flaggedForKick &&
                    (peer.kickVotes === 1
                      ? m.card_votes_one()
                      : m.card_votes_many({ count: peer.kickVotes }))}
                </span>
              )}
            </div>

            {/* Video-room indicators (camera on / screen shared). Visual only
                here — the row's aria-label carries the same words. */}
            {peer.hasVideo && (
              <Video className="h-4 w-4 shrink-0 text-sonic-accent" aria-hidden="true" />
            )}
            {peer.hasScreen && (
              <MonitorUp className="h-4 w-4 shrink-0 text-sonic-accent" aria-hidden="true" />
            )}

            {/* Status icon */}
            {peer.localMuted ? (
              <VolumeX className="h-4 w-4 shrink-0 text-sonic-400" aria-hidden="true" />
            ) : peer.isMusic ? (
              <Music className="h-4 w-4 shrink-0 text-sonic-accent" aria-hidden="true" />
            ) : peer.isMicStream ? (
              <Mic className="h-4 w-4 shrink-0 text-sonic-accent" aria-hidden="true" />
            ) : textOnly ? (
              <MicOff className="h-4 w-4 shrink-0 text-sonic-400" aria-hidden="true" />
            ) : peer.isMuted ? (
              <MicOff className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
            ) : (
              <Mic className="h-4 w-4 shrink-0 text-sonic-300" aria-hidden="true" />
            )}

            {/* Expand affordance — visibly indicates the row opens options on
                click / Enter (the aria-label says the same). */}
            <ChevronRight
              className={`h-4 w-4 shrink-0 transition-colors ${
                i === activeIdx ? "text-sonic-accent" : "text-sonic-300"
              }`}
              aria-hidden="true"
            />
          </li>
        );
      })}
    </ul>
  );
}

interface ParticipantOptionsProps {
  peer: PeerState;
  isSelf: boolean;
  hasMic: boolean;
  micGain: number;
  onMicGainChange?: (gain: number) => void;
  selfMonitor: boolean;
  onSelfMonitorChange?: (on: boolean) => void;
  // The same per-person quick keys as the list (volume digits, Ctrl+M, …).
  quickKeys: QuickKeyContext;
  onVolumeChange: (peerId: string, volume: number) => void;
  onLocalMuteChange: (peerId: string, muted: boolean) => void;
  showKick: boolean;
  onToggleKick: (peerId: string) => void;
  // Caster (Ecobox) only: offer an immediate "Remove caster" action.
  showKickCaster: boolean;
  onKickCaster: (peerId: string) => void;
  // Share/file media tile only: offer an immediate "Stop this stream" action.
  showStopStream: boolean;
  onStopStream: (producerId: string) => void;
  // Moderated rooms only: remove at once (no vote), mute for everyone, and
  // name/revoke as co-admin. The list gates each per row.
  showKickDirect?: boolean;
  onKickDirect?: (peerId: string) => void;
  showMuteForAll?: boolean;
  onMutePeer?: (peerId: string) => void;
  showSetAdmin?: boolean;
  onSetAdmin?: (peerId: string, admin: boolean) => void;
  // Video rooms only: "Describe X's video / screen" (Claude). Undefined elsewhere.
  onDescribeVideo?: (peerId: string, source: "camera" | "screen") => void;
  // Video rooms only: "Pin / Unpin X's video / screen". Undefined elsewhere.
  pinnedVideo?: PinnedVideo | null;
  onTogglePinVideo?: (peerId: string, source: "camera" | "screen") => void;
  announce: (message: string) => void;
  onClose: () => void;
}

const SLIDER_MIN = 0;
const SLIDER_MAX = 4;
// Keyboard step for value options. Coarser than the continuous mouse drag so a
// few Left/Right presses cover the range (10% per press).
const SLIDER_STEP = 0.1;
const clampVol = (v: number) =>
  Math.min(SLIDER_MAX, Math.max(SLIDER_MIN, Math.round(v * 100) / 100));
const toPercent = (v: number) => Math.round(v * 100);

interface OptionDef {
  id: string;
  kind: "slider" | "toggle";
  ariaLabel: string;
  // slider
  baseLabel?: string;
  value?: number;
  setValue?: (v: number) => void;
  // toggle
  activate?: () => void;
}

/**
 * Level-2 options for one participant/stream: an aria-activedescendant listbox
 * (the same pattern as Level 1 and Chat/AudioSourceDialog) whose items are ALL
 * role="option":
 *  - Arrow up/down move the active option.
 *  - On a value option (volume / mic level) Left/Right step it and Home/End jump
 *    to min/max; the new level is spoken via the live region. On a toggle option
 *    Home/End jump to the first/last option.
 *  - Enter/Space activate a toggle. role="option" cannot carry aria-pressed, so a
 *    toggle's state lives in its dynamic, localized label (Mute ↔ Unmute,
 *    vote-to-kick ↔ withdraw).
 *  - Escape/Backspace return to the participant list.
 */
function ParticipantOptions({
  peer,
  isSelf,
  hasMic,
  micGain,
  onMicGainChange,
  selfMonitor,
  onSelfMonitorChange,
  quickKeys,
  onVolumeChange,
  onLocalMuteChange,
  showKick,
  onToggleKick,
  showKickCaster,
  onKickCaster,
  showStopStream,
  onStopStream,
  showKickDirect = false,
  onKickDirect,
  showMuteForAll = false,
  onMutePeer,
  showSetAdmin = false,
  onSetAdmin,
  onDescribeVideo,
  pinnedVideo = null,
  onTogglePinVideo,
  announce,
  onClose,
}: ParticipantOptionsProps) {
  const name = peer.displayName;
  const votesPhrase =
    peer.kickVotes === 1 ? m.card_votes_one() : m.card_votes_many({ count: peer.kickVotes });

  // Options for this participant, in display order. Self gets the mic level
  // (and, in a video room with our camera on, pin/describe "my video").
  const opts: OptionDef[] = [];

  // Pin / unpin this peer's camera or screen (video rooms only). Offered while
  // that picture is LIVE — or while it is the current pin even though it isn't,
  // because a pin survives the camera going off and would otherwise become
  // impossible to remove until they turned it back on.
  const pinOption = (source: "camera" | "screen"): OptionDef | null => {
    if (!onTogglePinVideo) return null;
    const on = isPinned(pinnedVideo, peer.peerId, source);
    const live = source === "camera" ? peer.hasVideo : peer.hasScreen;
    if (!on && !live) return null;
    return {
      id: source === "camera" ? "pin-video" : "pin-screen",
      kind: "toggle",
      // No aria-pressed (role=option doesn't support it): like Mute/Unmute the
      // label itself carries the state.
      ariaLabel: isSelf
        ? on
          ? m.card_unpin_my_video()
          : m.card_pin_my_video()
        : source === "screen"
          ? on
            ? m.card_unpin_screen({ name })
            : m.card_pin_screen({ name })
          : on
            ? m.card_unpin_video({ name })
            : m.card_pin_video({ name }),
      activate: () => onTogglePinVideo(peer.peerId, source),
    };
  };
  const pushPin = (source: "camera" | "screen") => {
    const opt = pinOption(source);
    if (opt) opts.push(opt);
  };

  if (isSelf) {
    if (hasMic) {
      opts.push({
        id: "micgain",
        kind: "slider",
        baseLabel: m.card_your_mic_level(),
        value: micGain,
        setValue: (v) => onMicGainChange?.(v),
        ariaLabel: m.participants_level_value({
          label: m.card_your_mic_level(),
          percent: toPercent(micGain),
        }),
      });
      // Hear yourself (at the mic level above) until switched off. The label
      // carries the state, like Mute/Unmute.
      if (onSelfMonitorChange) {
        opts.push({
          id: "self-monitor",
          kind: "toggle",
          ariaLabel: selfMonitor ? m.participants_monitor_off() : m.participants_monitor_on(),
          activate: () => {
            const next = !selfMonitor;
            onSelfMonitorChange(next);
            announce(next ? m.announce_monitor_on() : m.announce_monitor_off());
          },
        });
      }
    }
    pushPin("camera");
    if (onDescribeVideo && peer.hasVideo) {
      opts.push({
        id: "describe-video",
        kind: "toggle",
        ariaLabel: m.card_describe_my_video(),
        activate: () => onDescribeVideo(peer.peerId, "camera"),
      });
    }
  } else {
    const volLabel = m.card_volume_for({ name });
    opts.push({
      id: "volume",
      kind: "slider",
      baseLabel: volLabel,
      value: peer.volume,
      setValue: (v) => onVolumeChange(peer.peerId, v),
      ariaLabel: m.participants_level_value({ label: volLabel, percent: toPercent(peer.volume) }),
    });
    opts.push({
      id: "mute",
      kind: "toggle",
      // No aria-pressed (role=option doesn't support it): the Mute/Unmute label
      // itself carries the state.
      ariaLabel: peer.localMuted ? m.participants_unmute({ name }) : m.participants_mute({ name }),
      activate: () => {
        const next = !peer.localMuted;
        onLocalMuteChange(peer.peerId, next);
        announce(next ? m.announce_local_muted({ name }) : m.announce_local_unmuted({ name }));
      },
    });
    // Moderated room: mute this person for everyone (soft — they can unmute).
    if (showMuteForAll && onMutePeer) {
      opts.push({
        id: "mute-for-all",
        kind: "toggle",
        ariaLabel: m.card_mute_for_all({ name }),
        activate: () => onMutePeer(peer.peerId),
      });
    }
    // Moderated room: name / revoke a co-admin. The label flips with the
    // person's current role (role="option" can't carry aria-pressed).
    if (showSetAdmin && onSetAdmin) {
      opts.push({
        id: "set-admin",
        kind: "toggle",
        ariaLabel: peer.isAdmin ? m.card_revoke_admin({ name }) : m.card_make_admin({ name }),
        activate: () => onSetAdmin(peer.peerId, !peer.isAdmin),
      });
    }
    if (showKick) {
      opts.push({
        id: "kick",
        kind: "toggle",
        // Likewise: the label flips between casting and withdrawing the vote, and
        // carries the running tally.
        ariaLabel: peer.iVotedKick
          ? peer.kickVotes > 0
            ? `${m.card_kick_withdraw_title({ name })}, ${votesPhrase}`
            : m.card_kick_withdraw_title({ name })
          : peer.kickVotes > 0
            ? m.card_kick_with_votes({ name, votes: votesPhrase })
            : m.card_kick({ name }),
        activate: () => onToggleKick(peer.peerId),
      });
    }
    // Moderated room: remove this person at once (no vote).
    if (showKickDirect && onKickDirect) {
      opts.push({
        id: "kick-now",
        kind: "toggle",
        ariaLabel: m.card_kick_now({ name }),
        activate: () => onKickDirect(peer.peerId),
      });
    }
    // Caster (Ecobox): an immediate, non-vote removal — available in any room.
    // It's not a toggle (no per-user state); activating removes the caster.
    if (showKickCaster) {
      opts.push({
        id: "remove-caster",
        kind: "toggle",
        ariaLabel: m.card_remove_caster({ name }),
        activate: () => onKickCaster(peer.peerId),
      });
    }
    // Share/file media tile: stop the stream (the tile's peerId IS the producerId).
    if (showStopStream) {
      opts.push({
        id: "stop-stream",
        kind: "toggle",
        ariaLabel: m.card_stop_stream({ name }),
        activate: () => onStopStream(peer.peerId),
      });
    }
    // Video room: pin their camera / screen to the stage (local view only).
    pushPin("camera");
    pushPin("screen");
    // Video room: have Claude describe a snapshot of their camera / screen.
    // Only offered while that picture is actually live.
    if (onDescribeVideo && peer.hasVideo) {
      opts.push({
        id: "describe-video",
        kind: "toggle",
        ariaLabel: m.card_describe_video({ name }),
        activate: () => onDescribeVideo(peer.peerId, "camera"),
      });
    }
    if (onDescribeVideo && peer.hasScreen) {
      opts.push({
        id: "describe-screen",
        kind: "toggle",
        ariaLabel: m.card_describe_screen({ name }),
        activate: () => onDescribeVideo(peer.peerId, "screen"),
      });
    }
  }

  const listRef = useRef<HTMLUListElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const [activeIdx, setActiveIdx] = useState(0);

  // Keep the active option valid when the set changes (kick appears/vanishes).
  useEffect(() => {
    setActiveIdx((i) => Math.min(Math.max(i, 0), Math.max(0, opts.length - 1)));
  }, [opts.length]);

  // On open, focus the listbox (or Back when there are no options).
  useEffect(() => {
    if (opts.length === 0) backRef.current?.focus();
    else listRef.current?.focus();
    // Mount only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const changeSlider = (opt: OptionDef, v: number) => {
    const next = clampVol(v);
    opt.setValue?.(next);
    // On each step announce only the value — the name/label was already heard
    // when arriving on the option (it stays in the option's resting aria-label).
    announce(m.participants_level_percent({ percent: toPercent(next) }));
  };

  // Escape / Backspace return to the list (handled on the outer container so it
  // works from the listbox or the Back button). No text inputs live here.
  const onContainerKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" || e.key === "Backspace") {
      e.preventDefault();
      onClose();
    }
  };

  const onListKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    if (handleQuickKey(e, quickKeys)) return;
    if (opts.length === 0) return;
    const last = opts.length - 1;
    const active = opts[Math.min(activeIdx, last)];
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        setActiveIdx((i) => Math.min(i + 1, last));
        break;
      case "ArrowUp":
        e.preventDefault();
        setActiveIdx((i) => Math.max(i - 1, 0));
        break;
      case "ArrowLeft":
        if (active.kind === "slider") {
          e.preventDefault();
          changeSlider(active, (active.value ?? 0) - SLIDER_STEP);
        }
        break;
      case "ArrowRight":
        if (active.kind === "slider") {
          e.preventDefault();
          changeSlider(active, (active.value ?? 0) + SLIDER_STEP);
        }
        break;
      case "Home":
        e.preventDefault();
        if (active.kind === "slider") changeSlider(active, SLIDER_MIN);
        else setActiveIdx(0);
        break;
      case "End":
        e.preventDefault();
        if (active.kind === "slider") changeSlider(active, SLIDER_MAX);
        else setActiveIdx(last);
        break;
      case "Enter":
      case " ":
        e.preventDefault();
        if (active.kind === "toggle") active.activate?.();
        break;
    }
  };

  const activeId = opts[activeIdx] ? `popt-${opts[activeIdx].id}` : undefined;

  return (
    <div
      onKeyDown={onContainerKeyDown}
      className="flex w-full max-w-md flex-col gap-3 rounded-xl border border-sonic-700 bg-sonic-800/40 p-3"
    >
      {/* Header: Back + participant name */}
      <div className="flex items-center gap-2 border-b border-sonic-700 pb-2">
        <button
          ref={backRef}
          type="button"
          onClick={onClose}
          aria-label={m.participants_back()}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-sonic-300 hover:bg-sonic-700 hover:text-sonic-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-sonic-accent/60"
        >
          <ChevronLeft className="h-4 w-4" aria-hidden="true" />
        </button>
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-sonic-100">{name}</h2>
      </div>

      {/* Video-room status line: what this participant is currently sharing.
          Visible icons + the same words as text, so it's read by the menu too. */}
      {(peer.hasVideo || peer.hasScreen) && (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-xs text-sonic-300">
          {peer.hasVideo && (
            <span className="flex items-center gap-1">
              <Video className="h-3.5 w-3.5 text-sonic-accent" aria-hidden="true" />
              {m.participants_sharing_video()}
            </span>
          )}
          {peer.hasScreen && (
            <span className="flex items-center gap-1">
              <MonitorUp className="h-3.5 w-3.5 text-sonic-accent" aria-hidden="true" />
              {m.participants_sharing_screen()}
            </span>
          )}
        </p>
      )}

      {opts.length === 0 ? (
        <p className="px-1 py-2 text-sm text-sonic-400">{m.participants_no_options()}</p>
      ) : (
        <ul
          ref={listRef}
          role="listbox"
          tabIndex={0}
          aria-label={m.participants_options_for({ name })}
          aria-activedescendant={activeId}
          onKeyDown={onListKeyDown}
          className="flex flex-col gap-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-sonic-accent/60"
        >
          {opts.map((opt, i) => {
            const isActive = i === activeIdx;
            const muteOn = opt.id === "mute" && peer.localMuted;
            const monitorOn = opt.id === "self-monitor" && selfMonitor;
            const kickOn = opt.id === "kick" && peer.iVotedKick;
            const removeCaster = opt.id === "remove-caster";
            const stopStream = opt.id === "stop-stream";
            const kickNow = opt.id === "kick-now";
            const muteForAll = opt.id === "mute-for-all";
            const setAdmin = opt.id === "set-admin";
            const describeVideo = opt.id === "describe-video";
            const describeScreen = opt.id === "describe-screen";
            const pinVideo = opt.id === "pin-video";
            const pinScreen = opt.id === "pin-screen";
            const pinOn =
              (pinVideo && isPinned(pinnedVideo, peer.peerId, "camera")) ||
              (pinScreen && isPinned(pinnedVideo, peer.peerId, "screen"));
            const destructive = removeCaster || stopStream || kickNow;
            return (
              <li
                key={opt.id}
                id={`popt-${opt.id}`}
                role="option"
                aria-selected={isActive}
                aria-label={opt.ariaLabel}
                onMouseDown={() => setActiveIdx(i)}
                onClick={() => {
                  setActiveIdx(i);
                  if (opt.kind === "toggle") opt.activate?.();
                }}
                className={`flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 text-sm font-medium transition-colors ${
                  kickOn
                    ? "bg-red-600 text-white"
                    : pinOn
                      ? "bg-sonic-accent/20 text-sonic-accent"
                      : muteOn || monitorOn
                        ? "bg-sonic-accent/20 text-sonic-accent"
                        : destructive
                          ? isActive
                            ? "bg-red-600/20 text-red-300"
                            : "text-red-400"
                          : isActive
                            ? "bg-sonic-accent/15 text-sonic-50"
                            : "text-sonic-200"
                }`}
              >
                {opt.kind === "slider" ? (
                  <>
                    {opt.id === "micgain" ? (
                      <Mic className="h-4 w-4 shrink-0 text-sonic-400" aria-hidden="true" />
                    ) : (
                      <Volume2 className="h-4 w-4 shrink-0 text-sonic-400" aria-hidden="true" />
                    )}
                    {/* Native range kept ONLY as a mouse-draggable visual; the
                        role="option" carries all the a11y, keyboard goes through
                        the listbox, so it's aria-hidden and not a tab stop. */}
                    <input
                      type="range"
                      min={SLIDER_MIN}
                      max={SLIDER_MAX}
                      step="0.01"
                      value={opt.value ?? 0}
                      onChange={(e) => opt.setValue?.(clampVol(parseFloat(e.target.value)))}
                      aria-hidden="true"
                      tabIndex={-1}
                      className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-sonic-600 accent-sonic-accent"
                    />
                  </>
                ) : opt.id === "mute" ? (
                  <>
                    {muteOn ? (
                      <VolumeX className="h-4 w-4 shrink-0" aria-hidden="true" />
                    ) : (
                      <Volume2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                    )}
                    <span className="truncate">
                      {muteOn ? m.participants_unmute({ name }) : m.participants_mute({ name })}
                    </span>
                  </>
                ) : opt.id === "self-monitor" ? (
                  <>
                    <Headphones className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span className="truncate">
                      {selfMonitor ? m.participants_monitor_off() : m.participants_monitor_on()}
                    </span>
                  </>
                ) : removeCaster ? (
                  <>
                    <Ban className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span className="truncate">{m.card_remove_caster_label()}</span>
                  </>
                ) : stopStream ? (
                  <>
                    <CircleStop className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span className="truncate">{m.card_stop_stream_label()}</span>
                  </>
                ) : kickNow ? (
                  <>
                    <UserX className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span className="truncate">{m.card_kick_now_label()}</span>
                  </>
                ) : muteForAll ? (
                  <>
                    <MicOffIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span className="truncate">{m.card_mute_for_all_label()}</span>
                  </>
                ) : setAdmin ? (
                  <>
                    {peer.isAdmin ? (
                      <ShieldOff className="h-4 w-4 shrink-0" aria-hidden="true" />
                    ) : (
                      <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
                    )}
                    <span className="truncate">
                      {peer.isAdmin ? m.card_revoke_admin_label() : m.card_make_admin_label()}
                    </span>
                  </>
                ) : pinVideo || pinScreen ? (
                  <>
                    {pinOn ? (
                      <PinOff className="h-4 w-4 shrink-0" aria-hidden="true" />
                    ) : (
                      <Pin className="h-4 w-4 shrink-0" aria-hidden="true" />
                    )}
                    <span className="truncate">
                      {isSelf
                        ? pinOn
                          ? m.card_unpin_my_video()
                          : m.card_pin_my_video()
                        : pinScreen
                          ? pinOn
                            ? m.card_unpin_screen_label()
                            : m.card_pin_screen_label()
                          : pinOn
                            ? m.card_unpin_video_label()
                            : m.card_pin_video_label()}
                    </span>
                  </>
                ) : describeVideo || describeScreen ? (
                  <>
                    <ScanEye className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span className="truncate">
                      {describeScreen
                        ? m.card_describe_screen_label()
                        : isSelf
                          ? m.card_describe_my_video()
                          : m.card_describe_video_label()}
                    </span>
                  </>
                ) : (
                  <>
                    <UserX className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>{m.card_kick_label()}</span>
                    {peer.kickVotes > 0 && (
                      <span aria-hidden="true" className="font-semibold">
                        ({peer.kickVotes})
                      </span>
                    )}
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
