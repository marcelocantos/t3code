import type { EnvironmentId, PluginPanelSnapshot } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";

const host = vi.hoisted(() => ({
  act: vi.fn(async (_request: unknown) => ({ _tag: "Success", value: {} })),
}));

vi.mock("./pluginState", async () => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    pluginPanelCommands: { act: { permissionAtom: () => allowed }, surface: {} },
    pluginLinks: { card: {} },
    usePluginPanelHeight: () => [320, () => {}],
  };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => host.act }));

import { PluginPanels, type PluginSectionProps } from "./PluginPanels";
import { PluginSurfaceHost } from "./PluginSurfaceHost";

function Section(props: PluginSectionProps) {
  return (
    <section aria-labelledby={props.headingId}>
      <h3 id={props.headingId}>{props.title}</h3>
      {props.actions}
      {props.children}
    </section>
  );
}

it("shows an empty list with header buttons as just its heading, and sends their actions without a row", async () => {
  const snapshots: ReadonlyArray<PluginPanelSnapshot> = [
    {
      pluginId: "orthograph",
      status: "connected",
      panels: [
        {
          id: "canvas",
          title: "Orthograph",
          rows: [],
          filters: [],
          filter: "all",
          actions: [{ kind: "plugin", id: "new", label: "New drawing", icon: "pencil" }],
        },
      ],
    },
  ];
  await using _screen = await render(
    <PluginSurfaceHost>
      <PluginPanels
        environmentId={"env" as EnvironmentId}
        target={{ scope: "environment" }}
        snapshots={snapshots}
        error={null}
        onFilter={() => {}}
        Section={Section}
        hoverSide="right"
        defaultHeight={320}
      />
    </PluginSurfaceHost>,
  );
  await expect.element(page.getByRole("heading", { name: "Orthograph" })).toBeVisible();
  expect(page.getByText("No items.").elements()).toHaveLength(0);
  expect(page.getByRole("region", { name: "Orthograph content" }).elements()).toHaveLength(0);

  await page.getByRole("button", { name: "New drawing" }).click();
  await vi.waitFor(() => expect(host.act).toHaveBeenCalledTimes(1));
  const [request] = host.act.mock.calls[0]!;
  expect(request).toEqual({
    environmentId: "env",
    input: {
      target: { scope: "environment" },
      pluginId: "orthograph",
      panelId: "canvas",
      actionId: "new",
    },
  });
});
