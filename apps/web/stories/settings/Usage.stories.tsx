import type { Meta, StoryObj } from "@storybook/react-vite";
import { userEvent, within } from "storybook/test";
import { manyUsageRows } from "../../test/fakes/usage-overview";
import { ORG_ID } from "../app";
import { dialogOpen, onPage } from "../plays";
import { asMember, settingsScreen } from "./page";

const meta = {
  title: "Web/Settings/Usage",
  parameters: { covers: { route: "/org/$orgId/settings/$section", files: ["components/usage/UsageOverview.tsx"] } },
} satisfies Meta;
export default meta;

/** Settings › Usage, as the workspace's owner sees it. */
export const Usage: StoryObj = { ...settingsScreen(`/org/${ORG_ID}/settings/usage`), tags: ["long-text"] };

/** The same section for a member with no extra permissions. */
export const Member: StoryObj = settingsScreen(`/org/${ORG_ID}/settings/usage`, { state: asMember });

/** The two summaries, or the full list opened from one of them. */
const breakdown = (open?: "model" | "agent"): StoryObj => ({
  ...settingsScreen(`/org/${ORG_ID}/settings/usage`, {
    state: manyUsageRows,
    play: async () => {
      const card = await onPage(`[aria-labelledby="uso-by-${open ?? "model"}"]`);
      card.scrollIntoView({ block: "center" });
      if (open) {
        await userEvent.click(within(card).getByRole("button"));
        await dialogOpen();
      }
    },
  }),
  tags: ["long-text", "mid-width"],
});

export const Summaries = breakdown();
export const AllModels = breakdown("model");
export const AllAgents = breakdown("agent");
