import type { Meta, StoryObj } from "@storybook/react-vite";
import type { FakeState } from "../../test/fake-api";
import { ORG_ID } from "../app";
import { dialogOpen, press } from "../plays";
import { settingsScreen } from "./page";

const meta = {
  title: "Web/Settings/Workspace dialogs",
  parameters: {
    covers: {
      route: "/org/$orgId/settings/$section",
      files: [
        "components/WorkspaceAccent.tsx",
        "components/WorkspaceModeDialog.tsx",
        "components/ProfilePhoto.tsx",
      ],
    },
  },
} satisfies Meta;
export default meta;

const GENERAL = `/org/${ORG_ID}/settings/general`;

const personal = (s: FakeState) => {
  const org = s.me?.organizations[0];
  if (org) org.mode = "personal";
  return s;
};

/** Accent color: the suggestions, the picker and a mention and a link in the color picked. */
export const AccentPicker: StoryObj = settingsScreen(GENERAL, {
  play: async () => {
    await press("Change color");
    await dialogOpen("Accent color");
  },
});

/** Switching a team's workspace to personal: what changes for everyone. */
export const SwitchToPersonal: StoryObj = settingsScreen(GENERAL, {
  play: async () => {
    await press("Switch to personal");
    await dialogOpen("Switch to a personal workspace");
  },
});

/** Switching a personal workspace to a team's: it asks the team's name. */
export const SwitchToTeam: StoryObj = settingsScreen(GENERAL, {
  state: personal,
  play: async () => {
    await press("Switch to team");
    await dialogOpen("Switch to a team workspace");
  },
});

/** Workspace logo, before a picture is chosen. */
export const LogoDialog: StoryObj = settingsScreen(GENERAL, {
  play: async () => {
    await press("Upload logo");
    await dialogOpen("Workspace logo");
  },
});
