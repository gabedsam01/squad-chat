import { useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import {
  Button,
  CODE_INPUT,
  GroupedFooter,
  GroupedHeader,
  GroupedList,
  GroupedTextField,
  Locked,
  TextField,
  UnderGroup,
} from "@/ui";
import { SPACE } from "@/ui/rhythm";
import { Note } from "../ai/parts";
import { NEXT_FIELD } from "../settings/parts";
import { TextArea } from "../shared/TextArea";
import type { StdioDraft } from "./logic";
import { Problem } from "./Problem";

/** Local stdio MCP form (ADR 9003), the mobile twin of web's `ConnectStdio`. */
export function ConnectStdio({
  draft,
  onChange,
  allowed,
  checking,
  checkFailed,
  invalid,
  error,
  busy,
}: {
  draft: StdioDraft;
  onChange: (key: keyof StdioDraft, value: string) => void;
  allowed: boolean;
  checking: boolean;
  checkFailed: boolean;
  invalid: boolean;
  error: string | null;
  busy: boolean;
}) {
  const { t } = useTranslation();
  const [envOpen, setEnvOpen] = useState(false);
  // Named with "Secret" so `source-rules.test.ts` recognizes the hidden JSON env field.
  const envSecret = draft.env;

  return (
    <>
      {checking ? (
        <View style={styles.notice}>
          <Note icon="info" live>
            {t("connectFlow.local.checking")}
          </Note>
        </View>
      ) : !allowed ? (
        <View style={styles.notice}>
          <Problem text={t(checkFailed ? "connectFlow.local.checkFailed" : "connectFlow.local.disabled")} />
        </View>
      ) : null}
      {invalid ? (
        <View style={styles.notice}>
          <Problem text={t("connectFlow.local.invalid")} />
        </View>
      ) : null}
      {error ? (
        <View style={styles.notice}>
          <Problem key={error} text={error} />
        </View>
      ) : null}
      <Locked when={busy || !allowed}>
        <GroupedHeader>{t("connectFlow.name")}</GroupedHeader>
        <GroupedList>
          <GroupedTextField
            label={t("connectFlow.name")}
            headed
            value={draft.name}
            onChangeText={(v) => onChange("name", v)}
            placeholder={t("connectFlow.namePlaceholder")}
            maxLength={80}
            {...NEXT_FIELD}
          />
        </GroupedList>
        <GroupedHeader>{t("connectFlow.local.command")}</GroupedHeader>
        <GroupedList>
          <GroupedTextField
            label={t("connectFlow.local.command")}
            headed
            value={draft.command}
            onChangeText={(v) => onChange("command", v)}
            placeholder={t("connectFlow.local.commandExample")}
            {...CODE_INPUT}
            {...NEXT_FIELD}
          />
        </GroupedList>
        <GroupedFooter>{t("connectFlow.local.commandHelp")}</GroupedFooter>
        <GroupedHeader>{t("connectFlow.local.args")}</GroupedHeader>
        <View style={styles.box}>
          <TextArea
            accessibilityLabel={t("connectFlow.local.args")}
            value={draft.args}
            onChangeText={(v) => onChange("args", v)}
            invalid={invalid}
            {...CODE_INPUT}
          />
        </View>
        <GroupedFooter>{t("connectFlow.local.argsHelp")}</GroupedFooter>
        <GroupedHeader>{t("connectFlow.local.cwd")}</GroupedHeader>
        <GroupedList>
          <GroupedTextField
            label={t("connectFlow.local.cwd")}
            headed
            value={draft.cwd}
            onChangeText={(v) => onChange("cwd", v)}
            {...CODE_INPUT}
          />
        </GroupedList>
        <GroupedFooter>{t("connectFlow.local.cwdHelp")}</GroupedFooter>
        <UnderGroup>
          <Button
            variant="text"
            size="sm"
            label={t("connectFlow.local.environment")}
            expanded={envOpen}
            onPress={() => setEnvOpen(!envOpen)}
          />
        </UnderGroup>
        {envOpen ? (
          <>
            <View style={styles.envField}>
              <TextField
                label={t("connectFlow.local.env")}
                value={envSecret}
                onChangeText={(v) => onChange("env", v)}
                secret
                lines
                invalid={invalid}
              />
            </View>
            <GroupedFooter>{t("connectFlow.local.envHelp")}</GroupedFooter>
          </>
        ) : null}
        <GroupedFooter>{t("connectFlow.local.permissions")}</GroupedFooter>
      </Locked>
    </>
  );
}

const styles = StyleSheet.create({
  notice: { paddingTop: SPACE[4] },
  box: { paddingTop: SPACE[2] },
  envField: { paddingTop: SPACE[3] },
});
