import type { Agent } from "@agenteschat/client";
import { Checkbox, Chip, CloseButton, CountChip, EmptyState, Locked } from "@agenteschat/ui";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import "./meeting.css";

export interface MeetingParticipantsProps {
  channelId: string;
  agents: Agent[];
  selectedIds: readonly string[];
  activeIds?: readonly string[];
  onToggle: (agentId: string) => void;
  onClose?: () => void;
  pending?: boolean;
}

/**
 * Dynamic N-agent picker matching MembersColumn's 264px pane layout.
 * Allows adding or removing any number of channel agents before and during a call.
 */
export function MeetingParticipants({
  channelId,
  agents,
  selectedIds,
  activeIds = [],
  onToggle,
  onClose,
  pending = false,
}: MeetingParticipantsProps) {
  const { t } = useTranslation();
  const baseId = useId();
  const selected = new Set(selectedIds);
  const active = new Set(activeIds);

  return (
    <aside className="meeting-side" aria-label={t("meeting.participantsTitle")}>
      <div className="meeting-side__head">
        <div>
          <h3 className="meeting-side__title">
            {t("meeting.participantsTitle")} <CountChip size="sm">{selectedIds.length}</CountChip>
          </h3>
          <p className="meeting-side__hint">{t("meeting.participantsHint")}</p>
        </div>
        {onClose && <CloseButton className="meeting-side__close" onClick={onClose} />}
      </div>
      {agents.length === 0 ? (
        <EmptyState size="panel" icon="agent">
          {t("meeting.noChannelAgents")}
        </EmptyState>
      ) : (
        <Locked when={pending}>
          <div className="meeting-side__list">
            {agents.map((agent) => {
              const id = `${baseId}-${agent.id}`;
              const isSelected = selected.has(agent.id);
              const isInCall = active.has(agent.id);
              return (
                <label
                  key={agent.id}
                  htmlFor={id}
                  className="meeting-side__row"
                  data-selected={isSelected ? "true" : undefined}
                >
                  <Checkbox
                    id={id}
                    checked={isSelected}
                    disabled={pending}
                    onCheckedChange={() => onToggle(agent.id)}
                  />
                  <AgentAvatar agentId={agent.id} channelId={channelId} size="sm" name={agent.name} />
                  <span className="meeting-side__info">
                    <span className="meeting-side__name">{agent.name}</span>
                    {agent.role && <span className="meeting-side__role">{agent.role}</span>}
                  </span>
                  {isInCall && <Chip tone="done">{t("meeting.inCallTag")}</Chip>}
                </label>
              );
            })}
          </div>
        </Locked>
      )}
    </aside>
  );
}
