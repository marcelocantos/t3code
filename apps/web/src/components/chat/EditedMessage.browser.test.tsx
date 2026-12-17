import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { EditedMessageBody } from "./EditedMessage";

describe("EditedMessageBody", () => {
  it("shows the latest text until the marker is clicked, then the diff, then the latest text again", async () => {
    await using screen = await render(
      <EditedMessageBody
        text="please move the blue square"
        originalText="please move the red square"
        marker="edited"
      >
        <span>please move the blue square</span>
      </EditedMessageBody>,
      // The marker does not navigate.
      { router: false },
    );

    await expect.element(screen.getByText("please move the blue square")).toBeInTheDocument();
    expect(screen.container.querySelector("[data-message-revision]")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Show what changed" }));

    expect(screen.container.querySelector("[data-message-revision]")).not.toBeNull();
    await expect.element(screen.getByText("red")).toBeInTheDocument();
    await expect.element(screen.getByText("blue")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Hide what changed" }));

    expect(screen.container.querySelector("[data-message-revision]")).toBeNull();
    await expect.element(screen.getByText("please move the blue square")).toBeInTheDocument();
  });
});
