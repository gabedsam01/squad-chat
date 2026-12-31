import { useOpenRouterModels } from "@agenteschat/client";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { Button, GroupedFooter, GroupedHeader, GroupedList, GroupedRow, SearchField } from "@/ui";
import { SPACE } from "@/ui/rhythm";
import { Note } from "./parts";

/**
 * The models an OpenRouter key uses (ADR 9005), the web's `OpenRouterModels` on the phone: the list read with the
 * key checked (when typing a new one), the good picks first, a search over it, and the ones chosen. Only those are
 * offered afterwards.
 */
export function OpenRouterChoices({
  orgId,
  apiKey,
  value,
  onChange,
  autoLoad = false,
  disabled = false,
}: {
  orgId: string;
  apiKey?: string | undefined;
  value: readonly string[];
  onChange: (models: string[]) => void;
  autoLoad?: boolean;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const list = useOpenRouterModels(orgId);
  const { mutate } = list;
  const [query, setQuery] = useState("");
  const seeded = useRef(false);
  const started = useRef(false);
  const models = list.data?.models;
  const loaded = models !== undefined;
  useEffect(() => {
    if (!autoLoad || started.current) return;
    started.current = true;
    mutate(apiKey?.trim() ? { apiKey: apiKey.trim() } : {});
  }, [autoLoad, apiKey, mutate]);
  useEffect(() => {
    if (!models || seeded.current || models.length === 0) return;
    seeded.current = true;
    // A saved choice is never replaced by the picks; only a new key starts from them (ADR 9005).
    if (value.length > 0) return;
    onChange(models.filter((m) => m.pick).map((m) => m.id));
  }, [models, onChange, value.length]);
  const words = query.trim().toLocaleLowerCase();
  const shown = (models ?? [])
    .filter((m) => !words || m.id.toLocaleLowerCase().includes(words) || m.label.toLocaleLowerCase().includes(words))
    .slice(0, 120);
  const chosen = new Set(value);
  return (
    <View style={styles.choices}>
      {!loaded ? (
        <Button
          variant="secondary"
          wide
          label={t("endpoint.fetch")}
          loading={list.isPending}
          disabled={disabled || list.isPending}
          onPress={() => mutate(apiKey?.trim() ? { apiKey: apiKey.trim() } : {})}
        />
      ) : (
        <>
          <GroupedHeader>{t("endpoint.choose")}</GroupedHeader>
          <SearchField
            value={query}
            onChangeText={setQuery}
            placeholder={t("endpoint.search")}
            accessibilityLabel={t("endpoint.search")}
          />
          {shown.length === 0 ? (
            <GroupedFooter>{t("common.noMatch", { q: query.trim() })}</GroupedFooter>
          ) : (
            <GroupedList>
              {shown.map((m) => (
                <GroupedRow
                  key={m.id}
                  label={m.label}
                  sub={m.id}
                  checked={chosen.has(m.id)}
                  many
                  disabled={disabled}
                  onPress={() => onChange(chosen.has(m.id) ? value.filter((v) => v !== m.id) : [...value, m.id])}
                />
              ))}
            </GroupedList>
          )}
        </>
      )}
      {list.isError ? (
        <Note icon="x" live inset>
          {t("mobile.ai.failed")}
        </Note>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  choices: { gap: SPACE[3] },
});
