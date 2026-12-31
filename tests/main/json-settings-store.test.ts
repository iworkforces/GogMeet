import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createMockSettings } from "../helpers/test-utils.js";
import { captureLog } from "../helpers/main-log.js";
import { fsError, type FsHook, type FsStep } from "./fs-hook.js";

const { appState, fsHook } = vi.hoisted(() => ({
  appState: { userData: "" },
  fsHook: { at: undefined } as FsHook,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const { hookFs } = await import("./fs-hook.js");
  return hookFs(await importOriginal<typeof import("node:fs/promises")>(), fsHook);
});

vi.mock("electron", () => ({
  app: {
    getPath: (name: string) => (name === "userData" ? appState.userData : "/tmp"),
  },
}));

describe("JsonSettingsStore", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "gogmeet-jss-"));
    appState.userData = dir;
    vi.resetModules();
  });

  afterEach(async () => {
    fsHook.at = undefined;
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it("loads defaults when missing, save and update round-trip", async () => {
    const { createJsonSettingsStore } =
      await import("../../src/main/infrastructure/settings/json-settings-store.js");
    const store = createJsonSettingsStore();
    const loaded = await store.load();
    expect(loaded.ok).toBe(true);
    const updated = await store.update({ openBeforeMinutes: 4, quietHoursEnabled: true });
    expect(updated.openBeforeMinutes).toBe(4);
    expect(store.get().openBeforeMinutes).toBe(4);
    await store.save(createMockSettings({ openBeforeMinutes: 6, showTomorrowMeetings: false }));
    const again = await store.load();
    expect(again.ok && again.value.openBeforeMinutes).toBe(6);
    expect(again.ok && again.value.showTomorrowMeetings).toBe(false);
  });

  it("handles corrupt file without throwing", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "settings.json"), "not-json", "utf-8");
    const { createJsonSettingsStore } =
      await import("../../src/main/infrastructure/settings/json-settings-store.js");
    const store = createJsonSettingsStore();
    const loaded = await store.load();
    expect(loaded).toHaveProperty("ok");
  });

  it("keeps the committed cache when a disk write fails and recovers on the next update", async () => {
    // Given a committed snapshot and a directory obstructing settings.json.
    const { createJsonSettingsStore } =
      await import("../../src/main/infrastructure/settings/json-settings-store.js");
    const store = createJsonSettingsStore();
    await store.load();
    const committed = await store.update({ openBeforeMinutes: 4 });
    const path = join(dir, "settings.json");
    await rm(path);
    await mkdir(path);

    // When persistence cannot write the proposed change.
    await expect(store.update({ openBeforeMinutes: 7 })).rejects.toThrow();

    // Then the prior cache survives, and a later save can commit normally.
    expect(store.get()).toEqual(committed);
    await rm(path, { recursive: true });
    const recovered = await store.update({ showCompletedTodayMeetings: true });
    expect(recovered).toEqual({ ...committed, showCompletedTodayMeetings: true });
    const reloaded = await createJsonSettingsStore().load();
    expect(reloaded).toEqual({ ok: true, value: recovered });
  });

  it("clamps openBeforeMinutes and migrates schema v1", async () => {
    await writeFile(
      join(dir, "settings.json"),
      JSON.stringify({
        schemaVersion: 1,
        openBeforeMinutes: 99,
        launchAtLogin: true,
        showTomorrowMeetings: true,
        windowAlert: false,
      }),
      "utf-8",
    );
    const { createJsonSettingsStore } =
      await import("../../src/main/infrastructure/settings/json-settings-store.js");
    const store = createJsonSettingsStore();
    const loaded = await store.load();
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value.openBeforeMinutes).toBeLessThanOrEqual(10);
      expect(loaded.value.schemaVersion).toBe(3);
      expect(loaded.value.showCompletedTodayMeetings).toBe(false);
    }
  });

  it("migrates v2 settings to v3 with showCompletedTodayMeetings default false", async () => {
    await writeFile(
      join(dir, "settings.json"),
      JSON.stringify({
        schemaVersion: 2,
        openBeforeMinutes: 2,
        launchAtLogin: false,
        showTomorrowMeetings: true,
        windowAlert: true,
        autoOpenEnabled: true,
        alertLeadSeconds: 60,
        nativeNotifications: true,
        lateJoinGraceMinutes: 0,
        quietHoursEnabled: false,
        quietHoursStart: "22:00",
        quietHoursEnd: "07:00",
      }),
      "utf-8",
    );
    const { createJsonSettingsStore } =
      await import("../../src/main/infrastructure/settings/json-settings-store.js");
    const store = createJsonSettingsStore();
    const loaded = await store.load();
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value.schemaVersion).toBe(3);
      expect(loaded.value.showCompletedTodayMeetings).toBe(false);
      expect(loaded.value.openBeforeMinutes).toBe(2);
    }

    // Rewrite persisted to v3
    const { readFile } = await import("node:fs/promises");
    const rewritten = JSON.parse(await readFile(join(dir, "settings.json"), "utf-8")) as {
      schemaVersion: number;
      showCompletedTodayMeetings?: boolean;
    };
    expect(rewritten.schemaVersion).toBe(3);
    expect(rewritten.showCompletedTodayMeetings).toBe(false);
  });

  it("round-trips explicit showCompletedTodayMeetings true across reload", async () => {
    const { createJsonSettingsStore } =
      await import("../../src/main/infrastructure/settings/json-settings-store.js");
    const store = createJsonSettingsStore();
    await store.load();
    const updated = await store.update({ showCompletedTodayMeetings: true });
    expect(updated.showCompletedTodayMeetings).toBe(true);

    const store2 = createJsonSettingsStore();
    const reloaded = await store2.load();
    expect(reloaded.ok && reloaded.value.showCompletedTodayMeetings).toBe(true);
  });

  it("ignores non-boolean showCompletedTodayMeetings on update", async () => {
    const { createJsonSettingsStore } =
      await import("../../src/main/infrastructure/settings/json-settings-store.js");
    const store = createJsonSettingsStore();
    await store.load();
    const next = await store.update({
      showCompletedTodayMeetings: "yes" as unknown as boolean,
    });
    expect(next.showCompletedTodayMeetings).toBe(false);
  });

  it("get throws before load and works after", async () => {
    const { createJsonSettingsStore } =
      await import("../../src/main/infrastructure/settings/json-settings-store.js");
    const store = createJsonSettingsStore();
    expect(() => store.get()).toThrow(/not loaded/);
    await store.load();
    expect(store.get().openBeforeMinutes).toBeDefined();
  });

  it("update merges partial quiet hours fields", async () => {
    const { createJsonSettingsStore } =
      await import("../../src/main/infrastructure/settings/json-settings-store.js");
    const store = createJsonSettingsStore();
    await store.load();
    const next = await store.update({
      quietHoursStart: "21:00",
      quietHoursEnd: "06:00",
      alertLeadSeconds: 30,
      lateJoinGraceMinutes: 5,
      nativeNotifications: false,
      autoOpenEnabled: false,
    });
    expect(next.quietHoursStart).toBe("21:00");
    expect(next.alertLeadSeconds).toBe(30);
    expect(next.lateJoinGraceMinutes).toBe(5);
  });

  describe("overlapping operations", () => {
    async function openStore() {
      const { createJsonSettingsStore } =
        await import("../../src/main/infrastructure/settings/json-settings-store.js");
      return createJsonSettingsStore();
    }

    async function onDisk(): Promise<Record<string, unknown>> {
      return JSON.parse(await readFile(join(dir, "settings.json"), "utf-8"));
    }

    /** Holds the first occurrence of a step open and counts how often the step is reached. */
    function hold(held: FsStep): { reached: Promise<void>; release: () => void; count: () => number } {
      const reached = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      let count = 0;
      fsHook.at = async (step) => {
        if (step !== held || ++count > 1) return;
        reached.resolve();
        await released.promise;
      };
      return { reached: reached.promise, release: released.resolve, count: () => count };
    }

    it("keeps both changes when two updates to different keys overlap", async () => {
      const store = await openStore();
      await store.load();
      const write = hold("flush");

      const first = store.update({ launchAtLogin: true });
      await write.reached;
      const second = store.update({ openBeforeMinutes: 7 });
      write.release();

      expect(await first).toMatchObject({ launchAtLogin: true, openBeforeMinutes: 1 });
      expect(await second).toMatchObject({ launchAtLogin: true, openBeforeMinutes: 7 });
      expect(store.get()).toMatchObject({ launchAtLogin: true, openBeforeMinutes: 7 });
      expect(await onDisk()).toEqual(store.get());
    });

    it("answers updates to one key in call order and ends with the later value", async () => {
      const store = await openStore();
      await store.load();
      const write = hold("flush");
      const settled: number[] = [];

      const first = store.update({ openBeforeMinutes: 3 });
      await write.reached;
      const second = store.update({ openBeforeMinutes: 8 });
      const both = [first, second].map((update) =>
        update.then((settings) => {
          settled.push(settings.openBeforeMinutes);
        }),
      );
      expect(write.count()).toBe(1);
      write.release();
      await Promise.all(both);

      expect(settled).toEqual([3, 8]);
      expect(store.get().openBeforeMinutes).toBe(8);
      expect(await onDisk()).toEqual(store.get());
    });

    it("rejects only the failed update and builds the next one on the last saved settings", async () => {
      const store = await openStore();
      await store.load();
      let writes = 0;
      fsHook.at = (step) => {
        if (step === "write" && ++writes === 2) throw fsError("ENOSPC");
      };

      const results = await Promise.allSettled([
        store.update({ openBeforeMinutes: 4 }),
        store.update({ openBeforeMinutes: 9, launchAtLogin: true }),
        store.update({ windowAlert: false }),
      ]);

      expect(results.map(({ status }) => status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
      expect(results[1]).toMatchObject({ reason: { code: "ENOSPC" } });
      expect(store.get()).toMatchObject({
        openBeforeMinutes: 4,
        launchAtLogin: false,
        windowAlert: false,
      });
      expect(await onDisk()).toEqual(store.get());
    });

    it("makes an update wait for a load that has not finished", async () => {
      await writeFile(join(dir, "settings.json"), JSON.stringify(createMockSettings({ alertLeadSeconds: 45 })));
      const store = await openStore();
      const read = hold("read");

      const loaded = store.load();
      await read.reached;
      const updated = store.update({ openBeforeMinutes: 6 });
      read.release();

      expect(await loaded).toMatchObject({ ok: true, value: { alertLeadSeconds: 45 } });
      expect(await updated).toMatchObject({ alertLeadSeconds: 45, openBeforeMinutes: 6 });
      expect(await onDisk()).toMatchObject({ alertLeadSeconds: 45, openBeforeMinutes: 6 });
    });

    it("runs migration, save and load in call order with updates", async () => {
      await writeFile(
        join(dir, "settings.json"),
        JSON.stringify({ schemaVersion: 1, openBeforeMinutes: 5 }),
      );
      const store = await openStore();
      const migration = hold("flush");

      const loaded = store.load();
      await migration.reached;
      const updated = store.update({ launchAtLogin: true });
      const saved = store.save(createMockSettings({ openBeforeMinutes: 9 }));
      const reloaded = store.load();
      migration.release();

      expect(await loaded).toMatchObject({ ok: true, value: { schemaVersion: 3, openBeforeMinutes: 5 } });
      expect(await updated).toMatchObject({ launchAtLogin: true, openBeforeMinutes: 5 });
      await saved;
      expect(await reloaded).toMatchObject({ ok: true, value: { openBeforeMinutes: 9 } });
      expect(migration.count()).toBe(3);
    });
  });

  describe("a settings file that cannot be used", () => {
    const damaged = ['{"openBeforeMinutes": 7, "launchAtLogin": tr', "", "[]"];

    async function loadedStore() {
      const { createJsonSettingsStore } =
        await import("../../src/main/infrastructure/settings/json-settings-store.js");
      const store = createJsonSettingsStore();
      return { store, loaded: await store.load() };
    }

    async function backups(): Promise<string[]> {
      return (await readdir(dir)).filter((name) => name !== "settings.json").sort();
    }

    function failReads(code: string): void {
      fsHook.at = (step) => {
        if (step === "read") throw fsError(code);
      };
    }

    it.each(damaged)("moves %j aside before anything is written", async (content) => {
      const path = join(dir, "settings.json");
      await writeFile(path, content);
      const steps: string[] = [];
      fsHook.at = (step) => {
        steps.push(step);
      };

      const { store, loaded } = await loadedStore();

      expect(store.get()).toEqual(createMockSettings());
      expect(steps).toEqual(["read", "rename"]);
      const [backup, ...others] = await backups();
      expect(others).toEqual([]);
      expect(loaded.ok ? "" : loaded.error).toContain(`kept as ${backup} in ${dir}`);

      const updated = await store.update({ openBeforeMinutes: 4 });
      expect(updated).toEqual(createMockSettings({ openBeforeMinutes: 4 }));
      expect(await readFile(join(dir, backup!), "utf-8")).toBe(content);
      expect(JSON.parse(await readFile(path, "utf-8"))).toEqual(updated);
      expect((await loadedStore()).loaded).toEqual({ ok: true, value: updated });
    });

    it("never puts the content of the file in an error or the log", async () => {
      const lines = captureLog();
      await writeFile(join(dir, "settings.json"), "my-private-note: true");

      const { loaded } = await loadedStore();

      expect(loaded.ok).toBe(false);
      expect(JSON.stringify(loaded)).not.toContain("my-priv");
      expect(lines).toEqual(["[error] (settings) file-damaged"]);
    });

    it("logs saves that fail once, and again when one works", async () => {
      const { store } = await loadedStore();
      const lines = captureLog();
      fsHook.at = (step) => {
        if (step === "write") throw fsError("ENOSPC");
      };
      for (const openBeforeMinutes of [2, 3, 4]) {
        await expect(store.update({ openBeforeMinutes })).rejects.toThrow("ENOSPC");
      }
      expect(lines).toEqual([
        "[warn] (settings) save-failed error=Error code=ENOSPC message=[redacted]",
      ]);

      fsHook.at = undefined;
      await store.update({ openBeforeMinutes: 5 });
      expect(lines).toHaveLength(2);
      expect(lines[1]).toContain("[info] (settings) save-failure-ended error=Error code=ENOSPC ");
      expect(lines[1]).toContain(" failures=3 ");
    });

    it("keeps only the latest backups", async () => {
      const { MAX_SETTINGS_BACKUPS } =
        await import("../../src/main/infrastructure/settings/json-settings-store.js");
      const now = vi.spyOn(Date.prototype, "toISOString");
      const written: string[] = [];
      for (let day = 1; day <= MAX_SETTINGS_BACKUPS + 2; day++) {
        now.mockReturnValueOnce(`2026-01-0${day}T00:00:00.000Z`);
        await writeFile(join(dir, "settings.json"), `damaged ${day}`);
        expect((await loadedStore()).loaded.ok).toBe(false);
        written.push(`damaged ${day}`);
      }

      const contents = await Promise.all(
        (await backups()).map((name) => readFile(join(dir, name), "utf-8")),
      );
      expect(contents).toEqual(written.slice(-MAX_SETTINGS_BACKUPS));

      // A clock that went back must not make the newest backup the first to go.
      now.mockReturnValueOnce("2025-01-01T00:00:00.000Z");
      await writeFile(join(dir, "settings.json"), "after the clock change");
      await loadedStore();
      const names = await backups();
      expect(names).toHaveLength(MAX_SETTINGS_BACKUPS);
      expect(await readFile(join(dir, names[0]!), "utf-8")).toBe("after the clock change");
    });

    it("merges an update into the real settings once the file can be read again", async () => {
      const saved = createMockSettings({ alertLeadSeconds: 45, launchAtLogin: true });
      await writeFile(join(dir, "settings.json"), JSON.stringify(saved));
      failReads("EACCES");
      const { store, loaded } = await loadedStore();
      expect(loaded).toMatchObject({ ok: false, error: expect.stringContaining("EACCES") });
      expect(store.get()).toEqual(createMockSettings());

      fsHook.at = undefined;
      const updated = await store.update({ openBeforeMinutes: 6 });

      expect(updated).toEqual({ ...saved, openBeforeMinutes: 6 });
      expect(JSON.parse(await readFile(join(dir, "settings.json"), "utf-8"))).toEqual(updated);
      expect(await backups()).toEqual([]);
    });

    it("refuses to write over a file that stays unreadable", async () => {
      const content = JSON.stringify(createMockSettings({ alertLeadSeconds: 45 }));
      await writeFile(join(dir, "settings.json"), content);
      failReads("EIO");
      const { store } = await loadedStore();

      await expect(store.update({ openBeforeMinutes: 6 })).rejects.toThrow(/not saved.*EIO/);
      await expect(store.save(createMockSettings())).rejects.toThrow(/not saved.*EIO/);

      expect(store.get()).toEqual(createMockSettings());
      fsHook.at = undefined;
      expect(await readFile(join(dir, "settings.json"), "utf-8")).toBe(content);
      expect(await readdir(dir)).toEqual(["settings.json"]);
    });

    it("refuses to write over a damaged file that cannot be moved aside", async () => {
      const path = join(dir, "settings.json");
      await writeFile(path, "damaged");
      fsHook.at = (step, from) => {
        if (step === "rename" && from === path) throw fsError("ENOSPC");
      };
      const lines = captureLog();
      const { store, loaded } = await loadedStore();
      expect(loaded.ok).toBe(false);

      await expect(store.update({ openBeforeMinutes: 6 })).rejects.toThrow(/not saved.*ENOSPC/);
      expect(await readFile(path, "utf-8")).toBe("damaged");
      expect(lines).toEqual([
        "[error] (settings) file-damaged error=Error code=ENOSPC message=[redacted]",
        "[error] (settings) file-damaged error=Error code=ENOSPC message=[redacted]",
        "[warn] (settings) save-failed reason=file-unread",
      ]);

      fsHook.at = undefined;
      expect((await store.update({ openBeforeMinutes: 6 })).openBeforeMinutes).toBe(6);
      expect(await readFile(join(dir, (await backups())[0]!), "utf-8")).toBe("damaged");
    });

    it("treats a missing file as a new user", async () => {
      const { store, loaded } = await loadedStore();
      expect(loaded).toEqual({ ok: true, value: createMockSettings() });
      expect(await readdir(dir)).toEqual([]);
      await store.update({ openBeforeMinutes: 2 });
      expect(await readdir(dir)).toEqual(["settings.json"]);
    });
  });
});
