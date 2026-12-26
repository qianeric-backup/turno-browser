import { crc32, deflateSync } from "node:zlib";

/**
 * The Dock tile of an identity's Chrome on macOS, with `windowColor` on: each identity's Chrome
 * is its own process, so each gets its own tile while it runs. Chrome's `Browser.setDockTile`
 * (experimental) shows the image; it does nothing on other systems, where turno does not call it.
 */

/** A square PNG of `size` px: a rounded tile in `rgb` (0xRRGGBB) with a white ring, inside a margin. */
export function dockTilePng(rgb: number, size = 128): Buffer {
  const color = [(rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255, 255];
  const row = size * 4 + 1;
  const raw = Buffer.alloc(row * size);
  const c = (size - 1) / 2;
  const [half, corner] = [size * 0.4, size * 0.18];
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const dx = Math.max(Math.abs(x - c) - (half - corner), 0);
      const dy = Math.max(Math.abs(y - c) - (half - corner), 0);
      if (Math.abs(x - c) > half || Math.abs(y - c) > half || dx * dx + dy * dy > corner * corner) continue;
      const d = Math.hypot(x - c, y - c);
      raw.set(d >= size * 0.16 && d <= size * 0.24 ? [255, 255, 255, 255] : color, y * row + 1 + x * 4);
    }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8); // 8 bits per channel, RGBA
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** What `setDockTile` needs of a browser-level CDP session. */
interface DockCdp {
  send(method: "Browser.setDockTile", params: { image: string }): Promise<unknown>;
  detach(): Promise<void>;
}

/**
 * Sets the tile on macOS. A failure, or no answer within `timeoutMs` (the call is experimental),
 * writes one line to `log` and never fails the launch.
 */
export async function setDockTile(
  open: () => Promise<DockCdp>,
  rgb: number,
  log: (line: string) => void,
  platform: NodeJS.Platform = process.platform,
  timeoutMs = 5000,
): Promise<void> {
  if (platform !== "darwin") return;
  let session: DockCdp | undefined;
  let gaveUp = false;
  const detach = () => session?.detach().catch(() => {});
  const work = (async () => {
    session = await open();
    // A session that opens after the timeout is let go at once.
    if (gaveUp) return void (await detach());
    try {
      await session.send("Browser.setDockTile", { image: dockTilePng(rgb).toString("base64") });
    } finally {
      await detach();
    }
  })();
  // Settled later, after the timeout, it has nobody left to tell.
  work.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    await Promise.race([work, late]);
  } catch (err) {
    log(`the Dock tile was not set: ${(err instanceof Error ? err.message : String(err)).split("\n")[0]}`);
    // On a timeout, the session still waiting on the call is let go too.
    gaveUp = true;
    void detach();
  } finally {
    clearTimeout(timer);
  }
}
