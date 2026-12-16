import { describe, expect, it } from "vite-plus/test";

import { editNote, foldRevisionRows, messageEditView } from "./messageEdit.ts";

describe("editNote", () => {
  const cases = [
    {
      name: "short example sends the new text",
      was: "it doesn't back out. The selected object",
      now: "it doesn't back out the selected object",
      want: "📐✏️ Fold: «it doesn't back out. The selected…» → it doesn't back out the selected object",
    },
    {
      name: "punctuation and case merge into one change",
      was: "when the pad is rotated it doesn't back out. The selected object stays where it was before the turn",
      now: "when the pad is rotated it doesn't back out the selected object stays where it was before the turn",
      want: "📐✏️ Fold: «when the pad is rotated it…» … it doesn't back [out. The→out the] selected object stays …",
    },
    {
      name: "single word fix",
      was: "please move the red square to the left side now",
      now: "please move the blue square to the left side now",
      want: "📐✏️ Fold: «please move the red square to…» please move the [red→blue] square to the …",
    },
    {
      name: "insertion",
      was: "please send the report to Anna before the meeting starts tomorrow morning",
      now: "please send the final report to Anna before the meeting starts tomorrow morning",
      want: "📐✏️ Fold: «please send the report to Anna…» please send the [→final] report to Anna …",
    },
    {
      name: "deletion",
      was: "please send the very old report to Anna before the meeting starts tomorrow",
      now: "please send the old report to Anna before the meeting starts tomorrow",
      want: "📐✏️ Fold: «please send the very old report…» please send the [very→] old report to …",
    },
    {
      name: "two distant hunks",
      was: "one two three four five six seven eight nine ten eleven twelve thirteen fourteen",
      now: "ONE two three four five six seven eight nine ten eleven twelve thirteen fourteen!",
      want: "📐✏️ Fold: «one two three four five six…» [one→ONE] two three four … eleven twelve thirteen [fourteen→fourteen!]",
    },
    {
      name: "emoji and non-ASCII",
      was: "café 🎉 tonight at the usual place please and bring the 🍰 with you",
      now: "café 🎉 tomorrow at the usual place please and bring the 🍰 with you",
      want: "📐✏️ Fold: «café 🎉 tonight at the usual…» café 🎉 [tonight→tomorrow] at the usual …",
    },
    {
      name: "full rewrite falls back",
      was: "meet at noon by the river",
      now: "actually let us skip lunch",
      want: "📐✏️ Fold: «meet at noon by the river…» → actually let us skip lunch",
    },
    {
      name: "a one-word message falls back",
      was: "helo",
      now: "hello",
      want: "📐✏️ Fold: «helo…» → hello",
    },
    {
      name: "whitespace-only change falls back",
      was: "a  b",
      now: "a b",
      want: "📐✏️ Fold: «a b…» → a b",
    },
  ] as const;

  it.each(cases)("$name", (c) => {
    expect(editNote("Fold", c.was, c.now, "7", [])).toBe(c.want);
  });

  it("lengthens the quote until the edited message is the only one that opens that way", () => {
    const others = ["Yes do it now but only for the pad build".split(" ")];
    expect(
      editNote(
        "Fold",
        "Yes do it now but only for the watch",
        "Yes do it now but only for the watches",
        "4",
        others,
      ),
    ).toBe("📐✏️ Fold: «Yes do it now but only for the watch…» … only for the [watch→watches]");
  });

  it("names the position when two messages open the same way", () => {
    expect(editNote("Fold", "Yes, do it", "Yes, do it now", "6", [["Yes,", "do", "it"]])).toBe(
      "📐✏️ Fold: «Yes, do it…» (#6) → Yes, do it now",
    );
  });
});

describe("messageEditView", () => {
  it("shows the latest text and hides the diff until the marker is opened", () => {
    expect(
      messageEditView({
        text: "please move the blue square",
        originalText: "please move the red square",
        diffOpen: false,
      }),
    ).toEqual({
      text: "please move the blue square",
      marker: "edited",
      spans: null,
    });
  });

  it("shows the word diff in place of the latest text while the marker is open", () => {
    expect(
      messageEditView({
        text: "please move the blue square",
        originalText: "please move the red square",
        diffOpen: true,
      }),
    ).toEqual({
      text: "please move the blue square",
      marker: "edited",
      spans: [
        { kind: "same", text: "please move the " },
        { kind: "removed", text: "red" },
        { kind: "added", text: "blue" },
        { kind: "same", text: " square" },
      ],
    });
  });

  it("draws an unedited message as its text alone", () => {
    expect(messageEditView({ text: "hello", diffOpen: true })).toEqual({
      text: "hello",
      marker: null,
      spans: null,
    });
  });
});

describe("foldRevisionRows", () => {
  const row = (item: {
    readonly type: "user_message" | "assistant_message";
    readonly messageId: string;
    readonly text: string;
    readonly streaming?: boolean;
    readonly status?: string;
    readonly correctsMessageId?: string;
    readonly originalText?: string;
  }) => ({ item });

  it("hides the note sent to the agent and keeps the edited message's latest text", () => {
    const folded = foldRevisionRows([
      row({
        type: "user_message",
        messageId: "m1",
        text: "please move the blue square",
        originalText: "please move the red square",
      }),
      row({
        type: "user_message",
        messageId: "note",
        text: "📐✏️ Web: «please move the red square…» … the [red→blue] square",
        correctsMessageId: "m1",
      }),
    ]);
    expect(folded).toHaveLength(1);
    expect(folded[0]?.item.messageId).toBe("m1");
    expect(folded[0]?.item.text).toBe("please move the blue square");
  });

  it("shows an amended reply in place of the original, and hides the amendment", () => {
    const folded = foldRevisionRows([
      row({
        type: "assistant_message",
        messageId: "reply",
        text: "The square is red.",
        status: "completed",
      }),
      row({
        type: "assistant_message",
        messageId: "amend",
        text: "JEVONS-AMEND reply\nThe square is blue.",
        status: "completed",
      }),
    ]);
    expect(folded.map((entry) => entry.item.messageId)).toEqual(["reply"]);
    expect(folded[0]?.item).toMatchObject({
      text: "The square is blue.",
      originalText: "The square is red.",
    });
  });

  it("keeps an amendment whose target is missing, so the correction is not dropped", () => {
    const amendment = row({
      type: "assistant_message",
      messageId: "amend",
      text: "JEVONS-AMEND unknown\nMissing target.",
      status: "completed",
    });
    expect(foldRevisionRows([amendment])).toEqual([amendment]);
  });
});
