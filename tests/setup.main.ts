// Install .As<T>() cast extension for main-process tests.
import "./setup.as.js";

// Platform-absolute mock app root. Bare "/app" does not round-trip through
// fileURLToPath on Windows (drive letter required). vi.hoisted so the value is
// available inside the hoisted vi.mock factory.
const { MOCK_APP_PATH } = vi.hoisted(() => ({
  MOCK_APP_PATH: process.platform === "win32" ? "C:\\app" : "/app",
}));

vi.mock("electron", () => ({
  app: {
    getVersion: vi.fn().mockReturnValue("1.0.0"),
    quit: vi.fn(),
    dock: { hide: vi.fn(), show: vi.fn() },
    isPackaged: false,
    setAboutPanelOptions: vi.fn(),
    whenReady: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    showAboutPanel: vi.fn(),
    getPath: vi.fn().mockReturnValue("/tmp/test-user-data"),
    getAppPath: vi.fn().mockReturnValue(MOCK_APP_PATH),
  },
  commandLine: { appendSwitch: vi.fn() },
  // Google HTTP goes through Electron's net. Forward to the global fetch so suites can stub one name.
  net: {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init),
  },  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  },
  shell: {
    openExternal: vi.fn().mockResolvedValue(undefined),
  },
  clipboard: {
    writeText: vi.fn(),
    readText: vi.fn().mockReturnValue(""),
  },
  dialog: {
    showErrorBox: vi.fn(),
    showMessageBox: vi.fn().mockResolvedValue({ response: 0 }),
  },
  nativeTheme: {
    shouldUseDarkColors: false,
    on: vi.fn(),
  },
  BrowserWindow: Object.assign(
    vi.fn().mockImplementation(() => ({
      loadURL: vi.fn().mockResolvedValue(undefined),
      loadFile: vi.fn().mockResolvedValue(undefined),
      show: vi.fn(),
      hide: vi.fn(),
      focus: vi.fn(),
      destroy: vi.fn(),
      isVisible: vi.fn().mockReturnValue(false),
      getBounds: vi.fn().mockReturnValue({ x: 0, y: 0, width: 360, height: 480 }),
      setPosition: vi.fn(),
      setSize: vi.fn(),
      setAlwaysOnTop: vi.fn(),
      on: vi.fn(),
      removeListener: vi.fn(),
      webContents: {
        send: vi.fn(),
        on: vi.fn(),
        setWindowOpenHandler: vi.fn(),
      },
    })),
    {
      getAllWindows: vi.fn().mockReturnValue([]),
    }
  ),
  Notification: vi.fn().mockImplementation(() => ({
    show: vi.fn(),
  })),
  Tray: vi.fn().mockImplementation(() => ({
    setToolTip: vi.fn(),
    setTitle: vi.fn(),
    setImage: vi.fn(),
    on: vi.fn(),
    getBounds: vi.fn().mockReturnValue({ x: 100, y: 0, width: 22, height: 22 }),
    popUpContextMenu: vi.fn(),
  })),
  Menu: {
    buildFromTemplate: vi.fn().mockReturnValue({}),
  },
  screen: {
    getDisplayNearestPoint: vi.fn().mockReturnValue({
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
    }),
  },
  powerMonitor: {
    onBatteryPower: false,
    on: vi.fn(),
    removeAllListeners: vi.fn(),
  },
  powerSaveBlocker: {
    start: vi.fn().mockReturnValue(1),
    stop: vi.fn(),
    isStarted: vi.fn().mockReturnValue(false),
  },
  nativeImage: {
    createFromPath: vi
      .fn()
      .mockReturnValue({ toPNG: vi.fn().mockReturnValue(Buffer.alloc(0)), isEmpty: vi.fn().mockReturnValue(false) }),
    createEmpty: vi.fn().mockReturnValue({
      addRepresentation: vi.fn(),
      setTemplateImage: vi.fn(),
      isEmpty: vi.fn().mockReturnValue(true),
    }),
  },
  session: {
    defaultSession: {
      webRequest: { onHeadersReceived: vi.fn() },
    },
  },
}));
