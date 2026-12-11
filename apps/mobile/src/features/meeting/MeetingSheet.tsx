import {
  type Agent,
  type Channel,
  type ChannelMeetingView,
  type MeetingParticipantView,
  type MeetingTurnResponse,
  useChannelMeeting,
  useEndMeeting,
  useJoinMeeting,
  useMe,
  useMeetingSettings,
  useSendMeetingTurn,
  useUpdateMeetingParticipants,
} from "@agenteschat/client";
import { deviceFailure, errorText } from "@agenteschat/client/lib/errors";
import { can } from "@agenteschat/client/lib/permissions";
import { VOICE_MIN_MS } from "@agenteschat/client/lib/voice";
import {
  AudioModule,
  type AudioRecorder,
  getRecordingPermissionsAsync,
  type RecordingOptions,
  RecordingPresets,
  requestRecordingPermissionsAsync,
} from "expo-audio";
import { File, Paths } from "expo-file-system";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, Linking, Platform, StyleSheet, View } from "react-native";
import { appAudio, voiceAudio } from "@/lib/audio-mode";
import { reportError } from "@/lib/error-reports";
import { serverUrl } from "@/lib/server";
import { allowFeedbackWhileRecording } from "@/lib/voice-session";
import { useOrg } from "@/providers/org";
import {
  Button,
  Chip,
  EmptyState,
  GROUPED_ROW,
  GroupedFooter,
  GroupedHeader,
  GroupedList,
  GroupedRow,
  haptics,
  IconButton,
  LIST_AVATAR,
  ListRow,
  Locked,
  SHEET_X,
  Sheet,
  SheetBar,
  SkeletonList,
  Text,
  useToast,
} from "@/ui";
import { SPACE } from "@/ui/rhythm";
import { openLink } from "../links/open-link";
import { AgentFace, Face } from "../shared/Face";
import { LoadFailed } from "../shared/FirstUse";
import { useDirectory, useMeId, useWhen } from "../shared/hooks";
import { mustPrepare } from "../voice/logic";
import { playingId, startingId, startPlayback, stopPlayback, subscribePlayback } from "../voice/playback";
import {
  activeMeetingAgentIds,
  agentToggleSub,
  audioExtensionOf,
  isRawPcmMime,
  meetingSettingsUrl,
  meetingSetupState,
  participantStateKey,
  pcmBase64ToWavBytes,
  reconcileSelectedAgents,
  speakerEntityId,
  toggleAgentSelection,
} from "./logic";

const MEETING_SAMPLE_RATE = 22_050;
const MEETING_DETENTS = [0.85, 1];
const RECORDING: RecordingOptions = {
  ...RecordingPresets.HIGH_QUALITY,
  sampleRate: MEETING_SAMPLE_RATE,
  numberOfChannels: 1,
  bitRate: 48_000,
  isMeteringEnabled: false,
};

function nativeRecording(options: RecordingOptions) {
  return {
    extension: options.extension,
    sampleRate: options.sampleRate,
    numberOfChannels: options.numberOfChannels,
    bitRate: options.bitRate,
    isMeteringEnabled: options.isMeteringEnabled ?? false,
    directory: options.directory,
    fileName: options.fileName,
    ...(Platform.OS === "ios" ? options.ios : options.android),
  };
}

function removeFile(uri: string) {
  try {
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch {}
}

function playSingleReply(id: string, uri: string): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    let seen = false;
    let unsubscribe: (() => void) | null = null;
    const done = () => {
      if (settled) return;
      settled = true;
      unsubscribe?.();
      unsubscribe = null;
      resolve();
    };
    unsubscribe = subscribePlayback(() => {
      const active = playingId() === id || startingId() === id;
      if (active) seen = true;
      else if (seen) done();
    });
    void startPlayback({
      id,
      source: { uri },
      durationMs: 0,
      from: 0,
      speed: 1,
      onEnd: done,
      onError: done,
    }).catch(done);
  });
}

export interface MeetingSheetProps {
  open: boolean;
  onClose: () => void;
  orgId: string;
  channel: Channel;
  agentIds: readonly string[];
}

/**
 * Bottom sheet for turn-based voice meetings in a channel: participant state, dynamic N-agent selection,
 * push-to-talk audio recording with sequential TTS playback, live transcript, and end call controls.
 */
export function MeetingSheet({ open, onClose, orgId, channel, agentIds }: MeetingSheetProps) {
  const { t } = useTranslation();
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  const header = useMemo(
    () => <SheetBar title={t("meeting.roomTitle", { channel: channel.name })} onClose={onClose} />,
    [t, channel.name, onClose],
  );
  return (
    <Sheet open={open} onClose={onClose} onGone={() => setMounted(false)} header={header} detents={MEETING_DETENTS}>
      {mounted ? (
        <MeetingSheetBody open={open} onClose={onClose} orgId={orgId} channel={channel} agentIds={agentIds} />
      ) : null}
    </Sheet>
  );
}

function MeetingSheetBody({ open, onClose, orgId, channel, agentIds }: MeetingSheetProps) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const dir = useDirectory();
  const meId = useMeId();
  const meName = useMe().data?.user.name ?? "";
  const { org } = useOrg();
  const when = useWhen();
  const canConfigure = can(org, "configure");

  const meetingQuery = useChannelMeeting(orgId, channel.id, open);
  const settingsQuery = useMeetingSettings();
  const join = useJoinMeeting(orgId, channel.id);
  const updateParticipants = useUpdateMeetingParticipants(orgId, channel.id);
  const sendTurn = useSendMeetingTurn(orgId, channel.id);
  const end = useEndMeeting(orgId, channel.id);

  const meeting: ChannelMeetingView | null = meetingQuery.data ?? null;
  const isActive = meeting?.status === "active";

  const agents = useMemo(
    () => agentIds.map((id) => dir.agentById.get(id)).filter((a): a is Agent => Boolean(a)),
    [agentIds, dir.agentById],
  );
  const validAgentIds = useMemo(() => agents.map((a) => a.id), [agents]);

  const touchedSelection = useRef(false);
  const [selectedAgentIds, setSelectedAgentIds] = useState<string[]>(() =>
    meeting?.status === "active" ? activeMeetingAgentIds(meeting) : validAgentIds,
  );

  useEffect(() => {
    if (meeting?.status === "active") {
      setSelectedAgentIds(activeMeetingAgentIds(meeting));
      return;
    }
    setSelectedAgentIds((prev) => {
      if (!touchedSelection.current && prev.length === 0 && validAgentIds.length > 0) return validAgentIds;
      return reconcileSelectedAgents(prev, validAgentIds, meeting);
    });
  }, [meeting, validAgentIds]);

  const [recording, setRecording] = useState(false);
  const [micError, setMicError] = useState(false);
  const [speakingAgentId, setSpeakingAgentId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const recordingRef = useRef(false);
  recordingRef.current = recording;
  const recorderRef = useRef<AudioRecorder | null>(null);
  const playbackRunRef = useRef(0);

  const recorderNow = useCallback((): AudioRecorder => {
    if (!recorderRef.current) recorderRef.current = new AudioModule.AudioRecorder(nativeRecording(RECORDING));
    return recorderRef.current;
  }, []);

  const cancelPlayback = useCallback(() => {
    playbackRunRef.current += 1;
    setSpeakingAgentId(null);
    stopPlayback();
  }, []);

  const cancelRecording = useCallback(async () => {
    const recorder = recorderRef.current;
    if (!recordingRef.current && !recorder?.getStatus().isRecording) return;
    recordingRef.current = false;
    setRecording(false);
    try {
      await recorder?.stop();
    } catch {}
    if (recorder?.uri) removeFile(recorder.uri);
    void appAudio();
  }, []);

  useEffect(() => {
    if (!open) {
      cancelPlayback();
      void cancelRecording();
    }
  }, [open, cancelPlayback, cancelRecording]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      playbackRunRef.current += 1;
      stopPlayback();
      const recorder = recorderRef.current;
      if (recorder) {
        if (recordingRef.current || recorder.getStatus().isRecording) {
          void recorder.stop().catch(() => undefined);
          if (recorder.uri) removeFile(recorder.uri);
        }
        try {
          recorder.release();
        } catch {}
        recorderRef.current = null;
      }
      void appAudio();
    };
  }, []);

  const playReplies = useCallback(async (replies: MeetingTurnResponse["replies"]) => {
    const playable = replies.filter((r) => Boolean(r.audioBase64));
    if (playable.length === 0) return;
    const run = ++playbackRunRef.current;
    for (let i = 0; i < playable.length; i++) {
      if (!mountedRef.current || !openRef.current || playbackRunRef.current !== run) break;
      const reply = playable[i];
      if (!reply) continue;
      setSpeakingAgentId(reply.agentId);
      const ext = audioExtensionOf(reply.mimeType);
      const file = new File(Paths.cache, `meeting-reply-${run}-${i}.${ext}`);
      try {
        if (isRawPcmMime(reply.mimeType)) {
          file.write(pcmBase64ToWavBytes(reply.audioBase64, reply.sampleRate));
        } else {
          file.write(reply.audioBase64, { encoding: "base64" });
        }
        await playSingleReply(`meeting-reply-${run}-${i}`, file.uri);
      } finally {
        removeFile(file.uri);
      }
    }
    if (mountedRef.current && playbackRunRef.current === run) {
      setSpeakingAgentId(null);
    }
  }, []);

  const ensureMicPermission = useCallback(async (): Promise<boolean> => {
    const known = await getRecordingPermissionsAsync();
    if (known.granted) {
      setMicError(false);
      return true;
    }
    const asked = known.canAskAgain ? await requestRecordingPermissionsAsync() : known;
    if (asked.granted) {
      setMicError(false);
      return true;
    }
    setMicError(true);
    if (!asked.canAskAgain) {
      Alert.alert(t("voice.micBlocked"), t("voice.micBlockedHint"), [
        { text: t("voice.notNow"), style: "cancel" },
        { text: t("voice.openSettings"), onPress: () => void Linking.openSettings() },
      ]);
    }
    void appAudio();
    return false;
  }, [t]);

  const startRecording = useCallback(async () => {
    if (recordingRef.current || sendTurn.isPending || end.isPending) return;
    cancelPlayback();
    try {
      const permitted = await ensureMicPermission();
      if (!permitted || !mountedRef.current || !openRef.current) return;
      await voiceAudio(true);
      const recorder = recorderNow();
      if (mustPrepare(Platform.OS, recorder.getStatus())) {
        await recorder.prepareToRecordAsync();
      }
      if (!mountedRef.current || !openRef.current) {
        void appAudio();
        return;
      }
      allowFeedbackWhileRecording();
      recorder.record();
      haptics.medium();
      recordingRef.current = true;
      setRecording(true);
    } catch (error) {
      if (deviceFailure(error)) reportError(error, { where: "meeting.record" });
      toast({ title: t("voice.failed"), icon: "x" });
      recordingRef.current = false;
      setRecording(false);
      void appAudio();
    }
  }, [cancelPlayback, end.isPending, ensureMicPermission, recorderNow, sendTurn.isPending, t, toast]);

  const stopAndSendTurn = useCallback(async () => {
    if (!recordingRef.current) return;
    recordingRef.current = false;
    setRecording(false);
    const recorder = recorderNow();
    const durationMs = recorder.getStatus().durationMillis;
    let uri: string | null = null;
    try {
      await recorder.stop();
      uri = recorder.uri;
    } catch (error) {
      if (deviceFailure(error)) reportError(error, { where: "meeting.stop" });
      toast({ title: t("voice.failed"), icon: "x" });
      void appAudio();
      return;
    }
    await appAudio();
    if (!uri) {
      toast({ title: t("voice.failed"), icon: "x" });
      return;
    }
    if (durationMs > 0 && durationMs < VOICE_MIN_MS) {
      removeFile(uri);
      haptics.warning();
      toast({ title: t("voice.tooShort"), icon: "mic" });
      return;
    }
    let audioBase64 = "";
    try {
      audioBase64 = await new File(uri).base64();
    } finally {
      removeFile(uri);
    }
    if (!audioBase64) {
      toast({ title: t("voice.tooShort"), icon: "mic" });
      return;
    }
    const language = i18n.language?.slice(0, 2) || undefined;
    try {
      const response = await sendTurn.mutateAsync({
        audioBase64,
        mimeType: "audio/mp4",
        sampleRate: MEETING_SAMPLE_RATE,
        ...(language ? { language } : {}),
      });
      if (mountedRef.current && openRef.current && response.replies.length > 0) {
        await playReplies(response.replies);
      }
    } catch (error) {
      toast({ title: errorText(t, error, i18n.language), icon: "x" });
    }
  }, [i18n.language, playReplies, recorderNow, sendTurn, t, toast]);

  const handleToggleAgent = (agentId: string) => {
    touchedSelection.current = true;
    const next = toggleAgentSelection(selectedAgentIds, agentId);
    setSelectedAgentIds(next);
    if (isActive) {
      updateParticipants.mutate(next, {
        onError: (err) => {
          setSelectedAgentIds(activeMeetingAgentIds(meeting));
          toast({ title: errorText(t, err, i18n.language), icon: "x" });
        },
      });
    }
  };

  const handleJoin = () => {
    join.mutate(
      { agentIds: selectedAgentIds },
      { onError: (err) => toast({ title: errorText(t, err, i18n.language), icon: "x" }) },
    );
  };

  const handleEnd = () => {
    cancelPlayback();
    void cancelRecording();
    end.mutate(undefined, {
      onSuccess: () => onClose(),
      onError: (err) => toast({ title: errorText(t, err, i18n.language), icon: "x" }),
    });
  };

  const loading = (meetingQuery.isPending && !meeting) || settingsQuery.isPending;
  const setupState = meetingSetupState(settingsQuery.data);

  if (loading) {
    return (
      <View style={styles.bleed}>
        <SkeletonList rows={3} />
      </View>
    );
  }
  if (meetingQuery.isError && !meeting) {
    return <LoadFailed onRetry={() => void meetingQuery.refetch()} />;
  }
  if (setupState !== "ready") {
    return (
      <EmptyState
        icon="mic"
        title={t("meeting.setupTitle")}
        subtitle={t(setupState === "disabled" ? "meeting.setupDisabled" : "meeting.setupNeeded")}
        {...(canConfigure
          ? {
              action: (
                <Button
                  variant="primary"
                  label={t("meeting.openSettings")}
                  onPress={() => openLink(meetingSettingsUrl(serverUrl(), orgId))}
                />
              ),
            }
          : {})}
      />
    );
  }

  const agentMap = new Map(agents.map((a) => [a.id, a]));
  const shownAgentIds = selectedAgentIds.filter((id) => agentMap.has(id));
  const selectedSet = new Set(shownAgentIds);
  const activeAgentIds = isActive ? activeMeetingAgentIds(meeting) : [];
  const activeSet = new Set(activeAgentIds);
  const participantByAgent = new Map(
    (meeting?.participants ?? []).filter((p) => p.isAgent && p.agentId).map((p) => [p.agentId as string, p]),
  );

  const userState: MeetingParticipantView["state"] = recording
    ? "speaking"
    : micError
      ? "muted"
      : isActive
        ? "listening"
        : "idle";
  const statusLabel = recording
    ? t("voice.recording")
    : sendTurn.isPending
      ? t("meeting.state.thinking")
      : speakingAgentId
        ? t("meeting.state.speaking")
        : t(isActive ? "meeting.liveBadge" : "meeting.state.idle");
  const transcript = meeting?.transcript ?? [];

  return (
    <>
      <View style={styles.controls}>
        <View style={styles.chips}>
          <Chip
            icon={speakingAgentId ? "sound" : "mic"}
            tone={recording || sendTurn.isPending ? "wait" : "neutral"}
            label={statusLabel}
          />
          <Chip icon="members" label={t("meeting.agentsCount", { count: shownAgentIds.length })} />
          {speakingAgentId ? <IconButton icon="stop" small label={t("voice.stop")} onPress={cancelPlayback} /> : null}
        </View>
        {micError ? (
          <Text variant="footnote" tone="danger" accessibilityLiveRegion="polite">
            {t("meeting.micUnavailable")}
          </Text>
        ) : null}
        {isActive ? (
          recording ? (
            <>
              <Button variant="primary" wide label={t("voice.send")} onPress={() => void stopAndSendTurn()} />
              <Button variant="secondary" wide label={t("voice.discard")} onPress={() => void cancelRecording()} />
            </>
          ) : (
            <>
              <Button
                variant="primary"
                wide
                label={t("voice.record")}
                loading={sendTurn.isPending}
                disabled={end.isPending}
                onPress={() => void startRecording()}
              />
              <Button
                variant="secondary"
                danger
                wide
                label={t("meeting.endCall")}
                loading={end.isPending}
                disabled={sendTurn.isPending}
                onPress={handleEnd}
              />
            </>
          )
        ) : (
          <Button
            variant="primary"
            wide
            label={t("meeting.startCall")}
            loading={join.isPending}
            disabled={shownAgentIds.length === 0}
            onPress={handleJoin}
          />
        )}
      </View>

      <GroupedHeader>{t("meeting.participantsCount", { count: 1 + shownAgentIds.length })}</GroupedHeader>
      <GroupedList>
        <GroupedRow
          key="you"
          leading={<Face who={{ type: "person", id: meId }} size={GROUPED_ROW.lead} live={false} />}
          label={meName || t("meeting.youLabel")}
          sub={t("meeting.youLabel")}
          value={t(participantStateKey(userState))}
          {...(userState === "speaking" ? { valueTone: "ok" as const } : {})}
        />
        {shownAgentIds.map((agentId) => {
          const agent = agentMap.get(agentId);
          if (!agent) return null;
          const live = participantByAgent.get(agentId);
          const state: MeetingParticipantView["state"] =
            speakingAgentId === agentId
              ? "speaking"
              : sendTurn.isPending && isActive
                ? "thinking"
                : (live?.state ?? (isActive ? "listening" : "idle"));
          return (
            <GroupedRow
              key={agent.id}
              leading={
                <AgentFace
                  agentId={agent.id}
                  size={GROUPED_ROW.lead}
                  mode={state === "thinking" || state === "speaking" ? "run" : "idle"}
                  live={false}
                />
              }
              label={agent.name}
              {...(agent.role ? { sub: agent.role } : {})}
              value={t(participantStateKey(state))}
              {...(state === "speaking" ? { valueTone: "ok" as const } : {})}
            />
          );
        })}
      </GroupedList>
      {shownAgentIds.length === 0 ? <EmptyState size="inline" title={t("meeting.emptyAgents")} /> : null}

      <GroupedHeader>{t("meeting.participantsTitle")}</GroupedHeader>
      {agents.length === 0 ? (
        <EmptyState size="inline" icon="agent" title={t("meeting.noChannelAgents")} />
      ) : (
        <>
          <Locked when={updateParticipants.isPending}>
            <GroupedList>
              {agents.map((agent) => {
                const sub = agentToggleSub(agent.role, isActive && activeSet.has(agent.id), t("meeting.inCallTag"));
                return (
                  <GroupedRow
                    key={agent.id}
                    leading={<AgentFace agentId={agent.id} size={GROUPED_ROW.lead} live={false} />}
                    label={agent.name}
                    {...(sub ? { sub } : {})}
                    toggle={selectedSet.has(agent.id)}
                    disabled={updateParticipants.isPending}
                    onPress={() => handleToggleAgent(agent.id)}
                  />
                );
              })}
            </GroupedList>
          </Locked>
          <GroupedFooter>{t("meeting.participantsHint")}</GroupedFooter>
        </>
      )}

      <GroupedHeader>{t("meeting.transcriptTitle")}</GroupedHeader>
      {transcript.length === 0 ? (
        <EmptyState size="inline" title={t("meeting.transcriptEmpty")} />
      ) : (
        <View style={styles.bleed}>
          {transcript.map((entry, i) => (
            <ListRow
              key={`${entry.speakerId}-${entry.timestampMs}-${entry.text}`}
              leading={
                <Face
                  who={{ type: entry.isAgent ? "agent" : "person", id: speakerEntityId(entry.speakerId) }}
                  size={LIST_AVATAR}
                  live={false}
                />
              }
              title={entry.speakerName}
              {...(entry.isAgent ? { titleAside: <Chip label={t("meeting.agentBadge")} /> } : {})}
              time={when.time(new Date(entry.timestampMs).toISOString())}
              sub={entry.text}
              subLines={0}
              opens={false}
              divider={i > 0}
            />
          ))}
        </View>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  controls: { gap: SPACE[2] },
  chips: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: SPACE[2] },
  bleed: { marginHorizontal: -SHEET_X },
});
