import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import ChatMarkdown from "../ChatMarkdown";
import { EditedMessageBody } from "./EditedMessage";

describe("EditedMessageBody", () => {
  it.each(["edited", "amended"] as const)(
    "shows the latest %s text before and after viewing the diff",
    async (marker) => {
      const originalText = "please move the red square";
      const latestText = "please move the blue square";
      const message = (text: string, original?: string) => (
        <EditedMessageBody
          text={text}
          {...(original === undefined ? {} : { originalText: original })}
          marker={marker}
        >
          <ChatMarkdown cwd={undefined} text={text} />
        </EditedMessageBody>
      );
      // The marker does not navigate.
      await using screen = await render(message(originalText), { router: false });

      await expect.element(screen.getByText(originalText, { exact: true })).toBeVisible();
      await screen.rerender(message(latestText, originalText));
      await expect.element(screen.getByText(latestText, { exact: true })).toBeVisible();
      await expect.element(screen.getByText(originalText, { exact: true })).not.toBeInTheDocument();
      expect(screen.container.querySelector("[data-message-revision]")).toBeNull();

      await userEvent.click(screen.getByRole("button", { name: "Show what changed" }));
      expect(screen.container.querySelector("[data-message-revision]")).not.toBeNull();
      await expect.element(screen.getByText("red", { exact: true })).toBeVisible();
      await expect.element(screen.getByText("blue", { exact: true })).toBeVisible();

      await userEvent.click(screen.getByRole("button", { name: "Hide what changed" }));
      expect(screen.container.querySelector("[data-message-revision]")).toBeNull();
      await expect.element(screen.getByText(latestText, { exact: true })).toBeVisible();
    },
  );
});
