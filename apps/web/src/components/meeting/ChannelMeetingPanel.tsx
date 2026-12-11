import type { Agent, Channel, ChannelMeetingView } from "@agenteschat/client";
import {
  useEndMeeting,
  useJoinMeeting,
  useMeetingSettings,
  useSendMeetingTurn,
  useUpdateMeetingParticipants,
} from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { can } from "@agenteschat/client/lib/permissions";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import { MeetingStage } from "./MeetingStage";
import { useMeetingAudio } from "./useMeetingAudio";

export function ChannelMeetingPanel({
  channel,
  agents,
  meeting,
  meetingLoading,
  meetingError,
  onRetryMeeting,
  onClose,
}: {
  channel: Channel;
  agents: Agent[];
  meeting: ChannelMeetingView | null;
  meetingLoading: boolean;
  meetingError: unknown;
  onRetryMeeting: () => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const navigate = useNavigate();
  const toast = useToast();
  const settings = useMeetingSettings();
  const join = useJoinMeeting(org.id, channel.id);
  const updateParticipants = useUpdateMeetingParticipants(org.id, channel.id);
  const sendTurn = useSendMeetingTurn(org.id, channel.id);
  const end = useEndMeeting(org.id, channel.id);

  const [selectedAgentIds, setSelectedAgentIds] = useState<string[]>(() => agents.map((a) => a.id));
  const [muted, setMuted] = useState(false);
  const [speakingAgentId, setSpeakingAgentId] = useState<string | null>(null);

  const { mutateAsync: sendMeetingTurn } = sendTurn;
  const handleTurn = useCallback(
    async (audioBase64: string, mimeType: string, sampleRate?: number) => {
      try {
        const res = await sendMeetingTurn({
          audioBase64,
          mimeType,
          sampleRate,
          language: i18n.language?.split(/[-_]/)[0]?.toLowerCase() || undefined,
        });
        return res.replies;
      } catch (err) {
        toast.show(errorText(t, err), "error");
        return [];
      }
    },
    [i18n.language, sendMeetingTurn, t, toast],
  );
  const handleMicError = useCallback(() => setMuted(true), []);

  const { micError } = useMeetingAudio({
    meeting,
    muted,
    onTurn: handleTurn,
    onSpeaking: setSpeakingAgentId,
    onMicError: handleMicError,
  });

  useEffect(() => {
    if (meeting?.status !== "active") return;
    const activeAgents = meeting.participants.filter((p) => p.isAgent && p.agentId).map((p) => p.agentId as string);
    setSelectedAgentIds(activeAgents);
  }, [meeting?.status, meeting?.participants]);

  const toggleAgent = (agentId: string) => {
    setSelectedAgentIds((prev) => {
      const next = prev.includes(agentId) ? prev.filter((id) => id !== agentId) : [...prev, agentId];
      if (meeting?.status === "active") {
        updateParticipants.mutate(next, {
          onError: (err) => toast.show(errorText(t, err), "error"),
        });
      }
      return next;
    });
  };

  const s = settings.data;
  const disabledInSettings = Boolean(s && !s.enabled);
  const setupMissing = Boolean(s && s.enabled && (!s.livekitConfigured || !s.tts.active));

  return (
    <div className="channel__meeting-panel">
      <MeetingStage
        channel={channel}
        agents={agents}
        meeting={meeting}
        loading={meetingLoading || settings.isPending}
        error={meetingError}
        onRetry={onRetryMeeting}
        canConfigure={can(org, "configure")}
        setupMissing={setupMissing}
        disabledInSettings={disabledInSettings}
        onOpenSettings={() => {
          onClose();
          void navigate({ to: "/org/$orgId/settings/$section", params: { orgId: org.id, section: "meetings" } });
        }}
        selectedAgentIds={selectedAgentIds}
        onToggleAgent={toggleAgent}
        onJoin={(agentIds) => join.mutate({ agentIds }, { onError: (err) => toast.show(errorText(t, err), "error") })}
        onEnd={() =>
          end.mutate(undefined, {
            onSuccess: () => onClose(),
            onError: (err) => toast.show(errorText(t, err), "error"),
          })
        }
        onClose={onClose}
        joining={join.isPending}
        updatingParticipants={updateParticipants.isPending}
        ending={end.isPending}
        muted={muted}
        onMutedChange={setMuted}
        micError={micError}
        speakingAgentId={speakingAgentId}
      />
    </div>
  );
}
