import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { PreviousModel } from "./PreviousModel";
import * as native from "../tauri";

const hooks = vi.hoisted(() => ({ values: [] as unknown[], cursor: 0, effects: [] as Array<() => void | (() => void)> }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = hooks.cursor++;
    if (index >= hooks.values.length) hooks.values.push(initial);
    return [hooks.values[index], (next: unknown) => { hooks.values[index] = typeof next === "function" ? next(hooks.values[index]) : next; }];
  },
  useRef: (current: unknown) => ({ current }),
  useEffect: (effect: () => void | (() => void)) => hooks.effects.push(effect),
}));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../tauri", () => ({ getLocalScribeStatus: vi.fn(), downloadLocalScribe: vi.fn(), pauseLocalScribe: vi.fn(), deleteLocalScribe: vi.fn() }));
function render() { hooks.cursor = 0; return PreviousModel(); }
function action(node: ReactNode, label: string): () => void {
  if (!node || typeof node !== "object" || !("props" in node)) throw Error("No button");
  const element = node as ReactElement<{ children?: ReactNode; onClick?: () => void }>;
  if (element.type === "button" && renderToStaticMarkup(element).includes(label)) return element.props.onClick!;
  for (const child of [element.props.children].flat()) { try { return action(child, label); } catch { /* next sibling */ } }
  throw Error("No button");
}
beforeEach(() => {
  hooks.values = []; hooks.cursor = 0; hooks.effects = [];
  vi.resetAllMocks();
  vi.mocked(native.getLocalScribeStatus).mockResolvedValue({ installed: false, downloadBytes: 100, partialBytes: 50, downloading: false, engineAvailable: true, engineError: null });
  vi.mocked(native.downloadLocalScribe).mockResolvedValue();
  vi.mocked(native.pauseLocalScribe).mockResolvedValue();
  vi.mocked(native.deleteLocalScribe).mockResolvedValue();
});

it("only removes old model files on explicit confirmation", async () => {
  render();
  const cleanups = hooks.effects.splice(0).map((effect) => effect());
  await vi.waitFor(() => expect(renderToStaticMarkup(render())).toContain("Free 1 MB"));
  action(render(), "Free 1 MB")();
  action(render(), "Cancel")();
  expect(native.deleteLocalScribe).not.toHaveBeenCalled();
  action(render(), "Free 1 MB")();
  action(render(), "Remove model")();
  await vi.waitFor(() => expect(render()).toBeNull());
  expect(native.deleteLocalScribe).toHaveBeenCalledOnce();
  expect(native.downloadLocalScribe).not.toHaveBeenCalled();
  for (const cleanup of cleanups) cleanup?.();
});

it("stays hidden without an old model", async () => {
  vi.mocked(native.getLocalScribeStatus).mockResolvedValue({ installed: false, downloadBytes: 100, partialBytes: 0, downloading: false, engineAvailable: true, engineError: null });
  expect(render()).toBeNull();
  hooks.effects.splice(0).forEach((effect) => effect());
  await Promise.resolve();
  expect(render()).toBeNull();
  expect(native.deleteLocalScribe).not.toHaveBeenCalled();
});
