import { EnvironmentId, MessageId } from "@t3tools/contracts";
import { createRef, type ComponentProps } from "react";
import { type LegendListRef } from "@legendapp/list/react";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { MessagesTimeline } from "./MessagesTimeline";

const AUDIO_SRC =
  "data:audio/wav;base64,UklGRiUAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQEAAACA";
const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const CREATED_AT = "2026-03-17T19:12:28.000Z";
// The bubble's top padding (p-3) is the band the Edit link lives in.
const BAND_PX = 12;
// Screenshots are written only when a run names a directory for them.
const SHOT_DIR = import.meta.env.VITE_EDIT_LINK_SHOTS as string | undefined;

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];

function message(
  text: string,
  id: string,
  overrides: Partial<Extract<Entry, { kind: "message" }>["message"]> = {},
): Entry {
  return {
    id: `entry-${id}`,
    kind: "message",
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make(id),
      role: "user",
      text,
      runId: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      streaming: false,
      ...overrides,
    },
  };
}

async function mount(entries: Entry[], width = 640) {
  await page.viewport(width + 40, 720);
  const container = document.createElement("div");
  container.style.cssText = `height: 480px; width: ${width}px; display: flex; flex-direction: column;`;
  const screen = await render(
    <MessagesTimeline
      isWorking={false}
      listRef={createRef<LegendListRef | null>()}
      latestRun={null}
      turnDiffSummaries={[]}
      runs={[]}
      routeThreadKey={`environment-local:thread-${Math.random().toString(36).slice(2)}`}
      onOpenThread={() => {}}
      onForkFromRun={async () => {}}
      supportsConversationRollback={false}
      onRevertToTurnCount={() => {}}
      isRevertingCheckpoint={false}
      onImageExpand={() => {}}
      activeThreadEnvironmentId={ENVIRONMENT_ID}
      markdownCwd={undefined}
      resolvedTheme="light"
      timestampFormat="locale"
      workspaceRoot={undefined}
      anchorMessageId={null}
      onAnchorReady={() => {}}
      onAnchorSizeChanged={() => {}}
      contentInsetEndAdjustment={0}
      emptyPlaceholderInset={0}
      liveFollowEnabled
      onIsAtEndChange={() => {}}
      timelineEntries={entries}
      canOperateThread
    />,
    { container },
  );
  return screen;
}

const INTERACTIVE =
  "button, a[href], input, textarea, select, summary, audio, [role=button], [role=slider], [tabindex]";

/** What a pointer would reach over the bubble's top band and a margin around it, 1px apart. */
function scanTop(bubble: HTMLElement, edit: HTMLElement) {
  const box = bubble.getBoundingClientRect();
  const hits: Array<{ x: number; y: number }> = [];
  for (let y = Math.floor(box.top) - 10; y < box.top + BAND_PX + 30; y++) {
    for (let x = Math.floor(box.left) - 10; x < box.right + 10; x++) {
      const hit = document.elementFromPoint(x, y);
      if (hit !== null && (hit === edit || edit.contains(hit))) hits.push({ x, y });
    }
  }
  return {
    box,
    hits,
    top: Math.min(...hits.map((hit) => hit.y)) - box.top,
    bottom: Math.max(...hits.map((hit) => hit.y)) - box.top,
  };
}

/** sRGB channels of any CSS colour, through a canvas, over an opaque backdrop. */
function srgb(color: string): [number, number, number, number] {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
  return [r!, g!, b!, a! / 255];
}

function luminance([r, g, b]: readonly number[]) {
  const [lr, lg, lb] = [r!, g!, b!].map((channel) => {
    const unit = channel / 255;
    return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lr! + 0.7152 * lg! + 0.0722 * lb!;
}

/** WCAG contrast of the link's text, at its own and its opacity's alpha, over the bubble. */
function linkContrast(edit: HTMLElement, bubble: HTMLElement) {
  const back = srgb(getComputedStyle(bubble).backgroundColor);
  const [r, g, b, a] = srgb(getComputedStyle(edit).color);
  const alpha = a * Number(getComputedStyle(edit).opacity);
  const ink = [r, g, b].map((channel, i) => channel * alpha + back[i]! * (1 - alpha));
  const [hi, lo] = [luminance(ink), luminance(back)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

async function shot(name: string, element: HTMLElement) {
  if (SHOT_DIR === undefined) return;
  await page.screenshot({ element, path: `${SHOT_DIR}/${name}.png`, save: true });
}

const FIXTURES = {
  "one-liner": message("Fix the flaky test", "one"),
  wrapped: message(
    "Please look at the timeline row and make the Edit link fade in on hover. ".repeat(4),
    "wrapped",
  ),
  edited: message("The amended text of the message.", "edited", {
    originalText: "The original text of the message.",
  }),
  "link-first":
    // A first line whose top-right letters are a link.
    message(
      "Read https://example.com/a-fairly-long-address-that-reaches-the-right-edge-of-the-bubble-and-wraps",
      "link",
    ),
  "heading-first": message("# A heading first\n\nand then the text under it", "heading"),
  "code-fence-first": message("```ts\nconst answer = 42;\n```\n\nand then a sentence", "fence"),
  "audio-and-text": message("Listen to this", "audio", {
    attachments: [
      {
        type: "file",
        id: "attachment-one",
        name: "one.wav",
        mimeType: "audio/wav",
        sizeBytes: 45,
        previewUrl: AUDIO_SRC,
      },
    ],
  }),
} as const;

describe("the Edit link on a sent message", () => {
  it.each(Object.entries(FIXTURES))(
    "stays in the bubble's top padding band and click-through until hovered: %s",
    async (name, entry) => {
      await using screen = await mount([entry]);
      const bubble = await vi.waitFor(() => {
        const found = screen.container.querySelector<HTMLElement>("[data-user-message-bubble]");
        if (found === null) throw new Error("no bubble yet");
        return found;
      });
      const edit = screen
        .getByRole("button", { name: "Edit", exact: true })
        .element() as HTMLElement;
      expect(getComputedStyle(bubble).paddingTop).toBe(`${BAND_PX}px`);

      // Idle: invisible, and no point of the page reaches it.
      await shot(`${name}-idle`, bubble);
      expect(getComputedStyle(edit).opacity).toBe("0");
      expect(getComputedStyle(edit).pointerEvents).toBe("none");
      expect(scanTop(bubble, edit).hits).toEqual([]);

      // Hovered: visible, and it reaches only the padding band, with a pixel to spare.
      await userEvent.hover(bubble);
      await vi.waitFor(() => expect(getComputedStyle(edit).opacity).toBe("1"));
      await shot(`${name}-hover`, bubble);
      const hovered = scanTop(bubble, edit);
      expect(hovered.hits.length).toBeGreaterThan(0);
      expect(hovered.top).toBeGreaterThanOrEqual(0);
      expect(hovered.bottom).toBeLessThanOrEqual(BAND_PX - 1);
      // Every other control in the bubble starts below the link's box.
      for (const control of bubble.querySelectorAll<HTMLElement>(INTERACTIVE)) {
        if (control === edit || control.getClientRects().length === 0) continue;
        expect(control.getBoundingClientRect().top - hovered.box.top).toBeGreaterThanOrEqual(
          hovered.bottom + 1,
        );
      }
      // The first line's top-right letters, and the line's own link, are the text's.
      const firstLine = document.elementFromPoint(hovered.box.right - 18, hovered.box.top + 16);
      expect(firstLine).not.toBe(edit);
      expect(edit.contains(firstLine)).toBe(false);
      // Under every pixel of the link, from the first row of the first line down.
      const link = edit.getBoundingClientRect();
      for (let y = hovered.box.top + BAND_PX; y < hovered.box.top + BAND_PX + 8; y += 1) {
        for (let x = link.left; x < link.right; x += 1) {
          const hit = document.elementFromPoint(x, y);
          expect(hit !== null && edit.contains(hit)).toBe(false);
        }
      }
      expect(screen.container.querySelector("textarea")).toBeNull();
    },
  );

  it("puts the link under media sent without words, where the bubble has no padding band", async () => {
    await using screen = await mount([
      message("", "media", {
        attachments: [
          {
            type: "image",
            id: "shot",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 70,
            previewUrl:
              "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
          },
        ],
      }),
    ]);
    const edit = screen.getByRole("button", { name: "Edit", exact: true });
    await expect.element(edit).toBeVisible();
    const image = screen.container.querySelector("img")!;
    expect(getComputedStyle(edit.element()).position).toBe("static");
    expect(edit.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(
      image.getBoundingClientRect().bottom,
    );
  });

  it("offers the editor from the keyboard while the pointer is elsewhere", async () => {
    await using screen = await mount([FIXTURES["one-liner"]]);
    const edit = screen.getByRole("button", { name: "Edit", exact: true });
    await expect.element(edit).toBeInTheDocument();
    await userEvent.tab();
    await expect.element(edit).toHaveFocus();
    await vi.waitFor(() => expect(getComputedStyle(edit.element()).opacity).toBe("1"));
    expect(getComputedStyle(edit.element()).pointerEvents).toBe("auto");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByRole("textbox")).toBeVisible();
  });

  it.each(["light", "dark"] as const)(
    "stays visible and tappable on a touch screen, reaching only sideways along the band (%s)",
    async (theme) => {
      document.documentElement.classList.toggle("dark", theme === "dark");
      await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
      onTestFinished(async () => {
        document.documentElement.classList.remove("dark");
        await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
      });
      expect(matchMedia("(pointer: coarse)").matches).toBe(true);
      for (const [name, entry] of Object.entries(FIXTURES)) {
        await using screen = await mount([entry]);
        const bubble = await vi.waitFor(() => {
          const found = screen.container.querySelector<HTMLElement>("[data-user-message-bubble]");
          if (found === null) throw new Error("no bubble yet");
          return found;
        });
        const edit = screen
          .getByRole("button", { name: "Edit", exact: true })
          .element() as HTMLElement;
        await shot(`${name}-touch-${theme}`, bubble);
        expect(getComputedStyle(edit).pointerEvents).toBe("auto");
        expect(Number(getComputedStyle(edit).opacity)).toBeGreaterThanOrEqual(0.7);
        expect(linkContrast(edit, bubble)).toBeGreaterThanOrEqual(4.5);
        const touched = scanTop(bubble, edit);
        expect(touched.hits.length).toBeGreaterThan(0);
        expect(touched.bottom).toBeLessThanOrEqual(BAND_PX - 1);
        // Nothing above the band: the row clips it, so the target grows sideways only.
        expect(touched.top).toBeGreaterThanOrEqual(0);
        for (const control of bubble.querySelectorAll<HTMLElement>(INTERACTIVE)) {
          if (control === edit || control.getClientRects().length === 0) continue;
          expect(control.getBoundingClientRect().top - touched.box.top).toBeGreaterThanOrEqual(
            touched.bottom + 1,
          );
        }
      }
    },
  );
});
