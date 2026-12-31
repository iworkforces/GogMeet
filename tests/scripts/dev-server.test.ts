import { readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Server } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { isPortTaken, servesGogMeet } from "../../scripts/dev-server.js";

const root = join(import.meta.dirname, "../..");
const popover = readFileSync(join(root, "src/renderer/index.html"), "utf8");
const settings = readFileSync(join(root, "src/renderer/settings/index.html"), "utf8");
const otherApp = "<html><head><title>Other App</title></head><body>Log in to GogMeet</body></html>";

const hasIpv6Loopback = Object.values(networkInterfaces())
  .flat()
  .some((address) => address?.address === "::1");

/** Listens on one loopback address until the test ends and returns the port. */
async function listen(server: Server, host = "127.0.0.1", port = 0): Promise<number> {
  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  server.listen({ host, port }, listening.resolve);
  await listening.promise;
  onTestFinished(() => {
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

function pageServer(page: string, status = 200): Server {
  return createHttpServer((_request, response) => {
    response.writeHead(status, { "content-type": "text/html", connection: "close" });
    response.end(page);
  });
}

/** A port that was free a moment ago. */
async function freePort(): Promise<number> {
  const server = createTcpServer();
  const port = await listen(server);
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  return port;
}

describe("servesGogMeet", () => {
  it("accepts GogMeet's own page", async () => {
    expect(await servesGogMeet(await listen(pageServer(popover)))).toBe(true);
  });

  it.each([
    ["another project's page", otherApp],
    ["a page of GogMeet that is not the popover", settings],
    ["an empty page", ""],
  ])("refuses %s", async (_what, page) => {
    expect(await servesGogMeet(await listen(pageServer(page)))).toBe(false);
  });

  it("refuses a server that does not speak HTTP", async () => {
    const server = createTcpServer((socket) => {
      socket.on("error", () => socket.destroy());
      socket.once("data", () => socket.end("220 ready\r\n"));
    });
    expect(await servesGogMeet(await listen(server))).toBe(false);
  });

  it("is false while nothing listens", async () => {
    expect(await servesGogMeet(await freePort())).toBe(false);
  });

  it.skipIf(!hasIpv6Loopback)(
    "refuses our page when another server holds the same port on the other loopback address",
    async () => {
      const port = await listen(pageServer(popover), "::1");
      expect(await servesGogMeet(port)).toBe(true);
      await listen(pageServer(otherApp), "127.0.0.1", port);
      expect(await servesGogMeet(port)).toBe(false);
    },
  );
});

describe("isPortTaken", () => {
  it("is false for a free port", async () => {
    expect(await isPortTaken(await freePort())).toBe(false);
  });

  it("is true for any server, whatever it speaks", async () => {
    expect(await isPortTaken(await listen(pageServer(otherApp, 404)))).toBe(true);
    expect(await isPortTaken(await listen(createTcpServer()))).toBe(true);
  });

  it.skipIf(!hasIpv6Loopback)("sees a server on the IPv6 loopback address", async () => {
    expect(await isPortTaken(await listen(pageServer(otherApp), "::1"))).toBe(true);
  });
});
