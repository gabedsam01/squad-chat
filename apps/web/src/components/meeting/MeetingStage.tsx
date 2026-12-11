import type { Agent, Channel, ChannelMeetingView, MeetingParticipantView } from "@agenteschat/client";
import { formatTime } from "@agenteschat/client/lib/format";
import { Button, Chip, CloseButton, CountChip, EmptyState, ScrollArea, SettingNote } from "@agenteschat/ui";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar, PersonAvatar } from "@/components/AgentAvatar";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { MeetingParticipants } from "./MeetingParticipants";
import "./meeting.css";

export interface MeetingStageProps {
  channel: Channel;
  agents: Agent[];
  meeting: ChannelMeetingView | null;
  loading?: boolean;
  error?: unknown;
  onRetry?: () => void;
  canConfigure?: boolean;
  setupMissing?: boolean;
  disabledInSettings?: boolean;
  onOpenSettings?: () => void;
  selectedAgentIds: string[];
  onToggleAgent: (agentId: string) => void;
  onJoin: (agentIds: string[]) => void;
  onEnd: () => void;
  onClose: () => void;
  joining?: boolean;
  updatingParticipants?: boolean;
  ending?: boolean;
  muted?: boolean;
  onMutedChange?: (muted: boolean) => void;
  micError?: boolean;
  speakingAgentId?: string | null;
}

function participantStateIcon(state: MeetingParticipantView["state"]) {
  if (state === "speaking") return "sound" as const;
  if (state === "thinking") return "spinner" as const;
  if (state === "muted") return "micOff" as const;
  return "mic" as const;
}

function participantStateTone(state: MeetingParticipantView["state"]) {
  if (state === "speaking") return "done" as const;
  if (state === "thinking") return "waiting" as const;
  return "neutral" as const;
}

function stopMediaTracks(ref: { current: MediaStream | null }) {
  if (!ref.current) return;
  for (const track of ref.current.getTracks()) track.stop();
  ref.current = null;
}

/**
 * Google Meet-style voice meeting stage inside a channel:
 * participant grid (user + dynamic N agents), live transcript drawer, mic/end controls, and dynamic agent sidebar.
 */
export function MeetingStage({
  channel,
  agents,
  meeting,
  loading = false,
  error,
  onRetry,
  canConfigure = false,
  setupMissing = false,
  disabledInSettings = false,
  onOpenSettings,
  selectedAgentIds,
  onToggleAgent,
  onJoin,
  onEnd,
  onClose,
  joining = false,
  updatingParticipants = false,
  ending = false,
  muted: controlledMuted,
  onMutedChange,
  micError: controlledMicError,
  speakingAgentId = null,
}: MeetingStageProps) {
  const { t, i18n } = useTranslation();
  const { me } = useOrg();
  const [participantsOpen, setParticipantsOpen] = useState(() =>
    typeof window === "undefined" ? true : window.innerWidth > 760,
  );
  const [transcriptOpen, setTranscriptOpen] = useState(true);
  const [internalMuted, setInternalMuted] = useState(false);
  const [internalMicError, setInternalMicError] = useState(false);
  const streamRef = useRef<MediaStream | null>(null);
  const transcriptListRef = useRef<HTMLElement | null>(null);

  const isActive = meeting?.status === "active";
  const isControlled = controlledMuted !== undefined;
  const muted = isControlled ? controlledMuted : internalMuted;
  const micError = controlledMicError ?? internalMicError;

  const stopTracks = () => stopMediaTracks(streamRef);

  useEffect(() => {
    return () => {
      stopMediaTracks(streamRef);
    };
  }, []);

  const requestMic = async () => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setInternalMicError(true);
      setInternalMuted(true);
      return false;
    }
    try {
      stopTracks();
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      setInternalMicError(false);
      return true;
    } catch {
      setInternalMicError(true);
      setInternalMuted(true);
      return false;
    }
  };

  const toggleMic = async () => {
    if (isControlled) {
      onMutedChange?.(!muted);
      return;
    }
    if (muted) {
      const ok = await requestMic();
      if (ok) setInternalMuted(false);
      return;
    }
    for (const track of streamRef.current?.getAudioTracks() ?? []) track.enabled = false;
    setInternalMuted(true);
  };

  const handleJoin = async () => {
    if (!isControlled && !muted) await requestMic();
    onJoin(selectedAgentIds);
  };

  const handleEnd = () => {
    stopTracks();
    onEnd();
  };

  const agentMap = new Map(agents.map((a) => [a.id, a]));
  const activeAgentIds = (meeting?.participants ?? [])
    .filter((p) => p.isAgent && p.agentId)
    .map((p) => p.agentId as string);
  const shownAgentIds = selectedAgentIds.filter((id) => agentMap.has(id));
  const participantByAgent = new Map(
    (meeting?.participants ?? []).filter((p) => p.isAgent && p.agentId).map((p) => [p.agentId as string, p]),
  );

  const userState: MeetingParticipantView["state"] = muted ? "muted" : isActive ? "listening" : "idle";
  const transcript = meeting?.transcript ?? [];

  useEffect(() => {
    const list = transcriptListRef.current;
    if (!transcriptOpen || !list || transcript.length === 0) return;
    list.scrollTop = list.scrollHeight;
  }, [transcriptOpen, transcript.length]);

  return (
    <section className="meeting-stage" aria-label={t("meeting.roomTitle", { channel: channel.name })}>
      <header className="meeting-stage__bar">
        <div className="meeting-stage__bar-left">
          <Chip icon="phoneCall" tone={isActive ? "done" : "neutral"}>
            {t(isActive ? "meeting.liveBadge" : "meeting.title")}
          </Chip>
          <h2 className="meeting-stage__title">{t("meeting.roomTitle", { channel: channel.name })}</h2>
          <CountChip>{t("meeting.agentsCount", { count: shownAgentIds.length })}</CountChip>
        </div>
        <CloseButton label={t("meeting.closeStage")} onClick={onClose} />
      </header>

      <div className="meeting-stage__body">
        <div className="meeting-stage__content">
          {loading && !meeting ? (
            <LoadingList count={3} />
          ) : error && !meeting ? (
            <ErrorState error={error} onRetry={onRetry} />
          ) : disabledInSettings || setupMissing ? (
            <EmptyState
              icon="phoneCall"
              title={t("meeting.setupTitle")}
              actions={
                canConfigure && onOpenSettings ? (
                  <Button variant="primary" onClick={onOpenSettings}>
                    {t("meeting.openSettings")}
                  </Button>
                ) : undefined
              }
            >
              {t(disabledInSettings ? "meeting.setupDisabled" : "meeting.setupNeeded")}
            </EmptyState>
          ) : (
            <>
              <div className="meeting-stage__stage">
                <div className="meeting-stage__grid" data-count={1 + shownAgentIds.length}>
                  <article className="meeting-stage__tile" data-state={userState}>
                    <PersonAvatar id={me.user.id} name={me.user.name} size="lg" />
                    <h3 className="meeting-stage__tile-name">{me.user.name}</h3>
                    <span className="meeting-stage__tile-role">{t("meeting.youLabel")}</span>
                    <Chip icon={participantStateIcon(userState)} tone={participantStateTone(userState)}>
                      {t(`meeting.state.${userState}`)}
                    </Chip>
                  </article>
                  {shownAgentIds.map((agentId) => {
                    const agent = agentMap.get(agentId);
                    if (!agent) return null;
                    const live = participantByAgent.get(agentId);
                    const serverState =
                      speakingAgentId && live?.state === "speaking" && speakingAgentId !== agentId
                        ? "listening"
                        : live?.state;
                    const state: MeetingParticipantView["state"] =
                      isActive && speakingAgentId === agentId
                        ? "speaking"
                        : (serverState ?? (isActive ? "listening" : "idle"));
                    return (
                      <article key={agent.id} className="meeting-stage__tile" data-state={state}>
                        <AgentAvatar
                          agentId={agent.id}
                          channelId={channel.id}
                          name={agent.name}
                          size="lg"
                          running={state === "thinking" || state === "speaking"}
                          state={state === "speaking" ? "writing" : state === "thinking" ? "thinking" : "idle"}
                        />
                        <h3 className="meeting-stage__tile-name">{agent.name}</h3>
                        {agent.role && <span className="meeting-stage__tile-role">{agent.role}</span>}
                        <Chip icon={participantStateIcon(state)} tone={participantStateTone(state)}>
                          {t(`meeting.state.${state}`)}
                        </Chip>
                      </article>
                    );
                  })}
                </div>

                {shownAgentIds.length === 0 && (
                  <EmptyState size="inline" icon="agent">
                    {t("meeting.emptyAgents")}
                  </EmptyState>
                )}
              </div>

              {transcriptOpen && (
                <div className="meeting-stage__transcript">
                  <h3 className="meeting-stage__transcript-title">{t("meeting.transcriptTitle")}</h3>
                  <ScrollArea ref={transcriptListRef} className="meeting-stage__transcript-list">
                    {transcript.length === 0 ? (
                      <p className="meeting-stage__transcript-empty">{t("meeting.transcriptEmpty")}</p>
                    ) : (
                      transcript.map((entry) => (
                        <div
                          key={`${entry.speakerId}-${entry.timestampMs}-${entry.text}`}
                          className="meeting-stage__entry"
                        >
                          <div className="meeting-stage__entry-head">
                            <span className="meeting-stage__entry-speaker">{entry.speakerName}</span>
                            {entry.isAgent && <Chip>{t("meeting.agentBadge")}</Chip>}
                            <span>{formatTime(i18n.language, new Date(entry.timestampMs).toISOString())}</span>
                          </div>
                          <p className="meeting-stage__entry-text">{entry.text}</p>
                        </div>
                      ))
                    )}
                  </ScrollArea>
                </div>
              )}
            </>
          )}
        </div>

        {participantsOpen && !disabledInSettings && !setupMissing && (
          <MeetingParticipants
            channelId={channel.id}
            agents={agents}
            selectedIds={shownAgentIds}
            activeIds={isActive ? activeAgentIds : []}
            onToggle={onToggleAgent}
            onClose={() => setParticipantsOpen(false)}
            pending={updatingParticipants}
          />
        )}
      </div>

      {!disabledInSettings && !setupMissing && (
        <footer className="meeting-stage__controls">
          {micError && (
            <SettingNote icon="alert" className="meeting-stage__controls-note">
              {t("meeting.micUnavailable")}
            </SettingNote>
          )}
          <div className="meeting-stage__dock">
            <Button
              variant={muted ? "danger" : "default"}
              icon={muted ? "micOff" : "mic"}
              aria-pressed={muted}
              onClick={() => void toggleMic()}
            >
              {t(muted ? "meeting.unmute" : "meeting.mute")}
            </Button>
            <Button
              variant={transcriptOpen ? "default" : "ghost"}
              icon="note"
              aria-pressed={transcriptOpen}
              onClick={() => setTranscriptOpen((open) => !open)}
            >
              {t(transcriptOpen ? "meeting.hideTranscript" : "meeting.showTranscript")}
            </Button>
            <Button
              variant={participantsOpen ? "default" : "ghost"}
              icon="members"
              aria-pressed={participantsOpen}
              onClick={() => setParticipantsOpen((open) => !open)}
            >
              {t("meeting.agentsCount", { count: shownAgentIds.length })}
            </Button>
            {isActive ? (
              <Button variant="danger" icon="phoneOff" loading={ending} onClick={handleEnd}>
                {t("meeting.endCall")}
              </Button>
            ) : (
              <Button
                variant="primary"
                icon="phoneCall"
                disabled={shownAgentIds.length === 0}
                loading={joining}
                onClick={() => void handleJoin()}
              >
                {t("meeting.startCall")}
              </Button>
            )}
          </div>
        </footer>
      )}
    </section>
  );
}
