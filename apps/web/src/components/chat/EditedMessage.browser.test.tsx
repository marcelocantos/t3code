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
        please move the blue square
      </EditedMessageBody>,
      // The marker does not navigate.
      { router: false },
    );

    expect(screen.getByText("please move the blue square")).toBeInTheDocument();
    expect(screen.container.querySelector("[data-message-revision]")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Show what changed" }));

    expect(screen.container.querySelector("[data-message-revision]")).not.toBeNull();
    expect(screen.getByText("red")).toBeInTheDocument();
    expect(screen.getByText("blue")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Hide what changed" }));

    expect(screen.container.querySelector("[data-message-revision]")).toBeNull();
    expect(screen.getByText("please move the blue square")).toBeInTheDocument();
  });
});
