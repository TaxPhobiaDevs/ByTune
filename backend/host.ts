/**
 * Host RPC bridge for the Ritmo backend (isomorphic).
 *
 * - On Desktop (Node sidecar), `src-tauri` launches `backend/entry.ts` over
 *   NDJSON-RPC and `#runtime-default` resolves to `node-runtime.ts`.
 * - On iOS / iPadOS (Web Worker), `ios-worker.ts` installs `PlatformRuntimeIos`
 *   and `#runtime-default` resolves to `browser-default.ts`.
 *
 * ZERO `node:*` imports, ZERO `Buffer` dependency.
 */
import { defaultHostPaths, ensureDefaultRuntime } from "#runtime-default";
import { hexToBytes, utf8Decode } from "./runtime/iso";
import { getPlatformRuntime, hasPlatformRuntime } from "./runtime/types";

export interface HostPaths {
  userData: string;
  appData: string;
  downloads: string;
  music: string;
  appPath: string;
}

export interface HostConfig {
  paths: HostPaths;
  isPackaged: boolean;
  version: string;
  locale: string;
  countryCode: string;
  /** Hex-encoded 32-byte AES-256-GCM key protected by OS keyring in Rust. */
  masterKeyHex?: string;
}

export interface HostTransport {
  callHost: (method: string, params: unknown[]) => Promise<unknown>;
  emitEvent: (event: string, payload?: unknown) => void;
}

let config: HostConfig = {
  paths: defaultHostPaths(),
  isPackaged: false,
  version: "2.0.1",
  locale: Intl.DateTimeFormat().resolvedOptions().locale || "en-US",
  countryCode: "",
};

let masterKey: Uint8Array | null = null;
let transport: HostTransport = {
  callHost: async (method) => {
    throw new Error(`Host transport not ready for ${method}`);
  },
  emitEvent: () => undefined,
};

export function configureHost(next: Partial<HostConfig>, nextTransport?: HostTransport): void {
  if (next.paths) config = { ...config, paths: { ...config.paths, ...next.paths } };
  if (typeof next.isPackaged === "boolean") config.isPackaged = next.isPackaged;
  if (typeof next.version === "string" && next.version) config.version = next.version;
  if (typeof next.locale === "string" && next.locale) config.locale = next.locale;
  if (typeof next.countryCode === "string") config.countryCode = next.countryCode;
  if (typeof next.masterKeyHex === "string" && /^[0-9a-f]{64}$/i.test(next.masterKeyHex)) {
    masterKey = hexToBytes(next.masterKeyHex);
  }
  if (nextTransport) transport = nextTransport;
  if (!hasPlatformRuntime()) {
    ensureDefaultRuntime();
  }
}

export function hostConfig(): HostConfig {
  return config;
}

export function getHostPath(name: string): string {
  switch (name) {
    case "userData":
      return config.paths.userData;
    case "appData":
      return config.paths.appData;
    case "downloads":
      return config.paths.downloads;
    case "music":
      return config.paths.music;
    default:
      return config.paths.userData;
  }
}

export function isEncryptionAvailable(): boolean {
  if (masterKey !== null) return true;
  if (hasPlatformRuntime() && getPlatformRuntime().capabilities.target !== "node") {
    return getPlatformRuntime().secrets.isAvailable();
  }
  return false;
}

/** Synchronous authenticated encryption using the OS-keyring-protected master key. */
export function encryptBuffer(plaintext: string): Uint8Array {
  if (masterKey) {
    return ensureDefaultRuntime().crypto.aesGcmSeal(masterKey, plaintext);
  }
  if (hasPlatformRuntime() && getPlatformRuntime().capabilities.target !== "node") {
    return getPlatformRuntime().secrets.encryptString(plaintext);
  }
  throw new Error("Master key unavailable");
}

/** Synchronous authenticated decryption matching `encryptBuffer`. */
export function decryptBuffer(payload: Uint8Array): string {
  if (masterKey) {
    return ensureDefaultRuntime().crypto.aesGcmOpen(masterKey, payload);
  }
  if (hasPlatformRuntime() && getPlatformRuntime().capabilities.target !== "node") {
    return getPlatformRuntime().secrets.decryptString(payload);
  }
  throw new Error("Master key unavailable");
}

export function callHost<T = unknown>(method: string, ...params: unknown[]): Promise<T> {
  return transport.callHost(method, params) as Promise<T>;
}

export function emitEvent(event: string, payload?: unknown): void {
  transport.emitEvent(event, payload);
}

/* ------------------------------------------------------------------ */
/* Host facades used by backend/services/*                            */
/* ------------------------------------------------------------------ */

export const hostApp = {
  getPath: (name: string): string => getHostPath(name),
  getAppPath: (): string => hostConfig().paths.appPath,
  get isPackaged(): boolean {
    return hostConfig().isPackaged;
  },
  getLocale: (): string => hostConfig().locale,
  getLocaleCountryCode: (): string => hostConfig().countryCode,
  getVersion: (): string => hostConfig().version,
  setAsDefaultProtocolClient: (..._args: unknown[]): boolean => true,
};

export const hostSafeStorage = {
  isAvailable: (): boolean => isEncryptionAvailable(),
  isEncryptionAvailable: (): boolean => isEncryptionAvailable(),
  encryptString: (plaintext: string): Uint8Array => encryptBuffer(plaintext),
  decryptString: (encrypted: Uint8Array): string => decryptBuffer(encrypted),
};

export const hostShell = {
  openExternal: (url: string): Promise<void> => callHost<void>("host:openExternal", url),
  showItemInFolder: (p: string): Promise<void> => callHost<void>("host:revealPath", p),
  openPath: (p: string): Promise<string> => callHost<string>("host:openPath", p),
};

export const hostDialog = {
  showSaveDialog: async (
    parentOrOpts: unknown,
    maybeOpts?: unknown
  ): Promise<{ canceled: boolean; filePath?: string }> => {
    const opts = maybeOpts ?? parentOrOpts;
    return callHost<{ canceled: boolean; filePath?: string }>("host:showSaveDialog", opts);
  },
  showOpenDialog: async (
    parentOrOpts: unknown,
    maybeOpts?: unknown
  ): Promise<{ canceled: boolean; filePaths: string[] }> => {
    const opts = maybeOpts ?? parentOrOpts;
    return callHost<{ canceled: boolean; filePaths: string[] }>("host:showOpenDialog", opts);
  },
};

export const hostNativeImage = {
  createFromBuffer: (_buf: Uint8Array) => ({
    isEmpty: () => true,
    getSize: () => ({ width: 0, height: 0 }),
    resize: (_opts?: unknown) => ({ toJPEG: (_quality?: number) => new Uint8Array(0) }),
    toJPEG: (_quality?: number) => new Uint8Array(0),
  }),
};

export const hostSession = {
  fromPartition: (partition: string) => ({
    clearStorageData: async (): Promise<void> => {
      await callHost("host:clearAuthStorage", partition).catch(() => undefined);
    },
  }),
};

export { utf8Decode };
