import { inflateSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { dockTilePng, setDockTile } from "../src/dock-tile.js";

it("draws a PNG tile in the identity's color, with a white ring and clear corners", () => {
  const png = dockTilePng(0x19b6e6, 64);
  expect(png.subarray(1, 4).toString()).toBe("PNG");
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([64, 64]);
  const raw = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
  const at = (x: number, y: number) => [...raw.subarray(y * 257 + 1 + x * 4, y * 257 + 5 + x * 4)];
  expect(at(0, 0)).toEqual([0, 0, 0, 0]);
  expect(at(32, 12)).toEqual([0x19, 0xb6, 0xe6, 255]);
  expect(at(32, 19)).toEqual([255, 255, 255, 255]);
});

it("sets the tile only on macOS, and a failure, a rejection that is not an Error, or no answer never fails the launch", async () => {
  const send = vi.fn(async (_method: "Browser.setDockTile", _params: { image: string }): Promise<unknown> => ({}));
  const open = vi.fn(async () => ({ send, detach: async () => {} }));
  const log = vi.fn();
  await setDockTile(open, 0x19b6e6, log, "linux");
  expect(open).not.toHaveBeenCalled();
  await setDockTile(open, 0x19b6e6, log, "darwin");
  expect(send).toHaveBeenCalledWith("Browser.setDockTile", { image: dockTilePng(0x19b6e6).toString("base64") });
  expect(log).not.toHaveBeenCalled();
  // Only the first line of the message goes to the log.
  send.mockRejectedValueOnce(new Error("'Browser.setDockTile' wasn't found\nCall log:\n  - details"));
  await setDockTile(open, 0x19b6e6, log, "darwin");
  expect(log).toHaveBeenLastCalledWith("the Dock tile was not set: 'Browser.setDockTile' wasn't found");
  send.mockRejectedValueOnce("closed");
  await setDockTile(open, 0x19b6e6, log, "darwin");
  expect(log).toHaveBeenLastCalledWith("the Dock tile was not set: closed");
  // No answer: the session is let go, whether it was waiting on the call or opened too late.
  const detach = vi.fn(async () => {});
  send.mockReturnValueOnce(new Promise(() => {}));
  open.mockResolvedValueOnce({ send, detach });
  await setDockTile(open, 0x19b6e6, log, "darwin", 20);
  expect(log).toHaveBeenLastCalledWith("the Dock tile was not set: no answer in 20 ms");
  expect(detach).toHaveBeenCalledOnce();
  let opened: (cdp: { send: typeof send; detach: typeof detach }) => void = () => {};
  open.mockReturnValueOnce(new Promise((resolve) => (opened = resolve)));
  await setDockTile(open, 0x19b6e6, log, "darwin", 20);
  opened({ send, detach });
  await vi.waitFor(() => expect(detach).toHaveBeenCalledTimes(2));
  expect(send).toHaveBeenCalledTimes(4);
});
