import { createConnection } from "node:net";

/** `localhost` can mean either one, and two servers can hold the same port on different ones. */
const LOOPBACK_ADDRESSES = ["127.0.0.1", "::1"];

/** Title of `src/renderer/index.html`. Settings and the alert have their own. */
const POPOVER_TITLE = "<title>GogMeet</title>";

const PROBE_TIMEOUT_MS = 1000;

async function acceptsConnections(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
    socket.setTimeout(PROBE_TIMEOUT_MS, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

/** Whether any server, ours or not, listens on the port. */
export async function isPortTaken(port: number): Promise<boolean> {
  const taken = await Promise.all(LOOPBACK_ADDRESSES.map((host) => acceptsConnections(host, port)));
  return taken.includes(true);
}

/** The page on one address, or `null` when nothing listens there. */
async function fetchPage(host: string, port: number): Promise<string | null> {
  if (!(await acceptsConnections(host, port))) return null;
  const urlHost = host.includes(":") ? `[${host}]` : host;
  try {
    const response = await fetch(`http://${urlHost}:${port}/index.html`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return await response.text();
  } catch {
    // Still compiling, or not an HTTP server. Either way it is not our page yet.
    return "";
  }
}

/** Whether the port serves GogMeet's popover, and nothing else on either loopback address. */
export async function servesGogMeet(port: number): Promise<boolean> {
  const pages = await Promise.all(LOOPBACK_ADDRESSES.map((host) => fetchPage(host, port)));
  const served = pages.filter((page) => page !== null);
  return served.length > 0 && served.every((page) => page.includes(POPOVER_TITLE));
}
