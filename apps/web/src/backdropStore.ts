import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { create } from "zustand";

import { appAtomRegistry, subscribeAtomChanges } from "./rpc/atomRegistry";
import { localEnvironmentIdAtom } from "./state/primaryEnvironment";
import { environmentSession } from "./state/session";

const BACKDROP_STORAGE_KEY = "t3code:backdrop:v1";
const BACKDROP_CSS_VARIABLE = "--t3-backdrop-image";
const BACKDROP_ACTIVE_ATTRIBUTE = "data-backdrop-active";
const BACKDROPS_LIST_PATH = "/api/backdrops";
const BACKDROP_FILE_PATH_PREFIX = "/api/backdrops/file/";

interface PersistedBackdropPreference {
  readonly enabled: boolean;
}

export interface BackdropState {
  readonly files: ReadonlyArray<string>;
  readonly activeFile: string | null;
  readonly enabled: boolean;
  readonly loaded: boolean;
}

function readPersistedEnabled(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const raw = window.localStorage.getItem(BACKDROP_STORAGE_KEY);
    if (!raw) return true;
    const parsed = JSON.parse(raw) as Partial<PersistedBackdropPreference>;
    return parsed.enabled !== false;
  } catch {
    return true;
  }
}

function writePersistedEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      BACKDROP_STORAGE_KEY,
      JSON.stringify({ enabled } satisfies PersistedBackdropPreference),
    );
  } catch {}
}

export function pickRandomBackdrop(
  files: ReadonlyArray<string>,
  current: string | null,
  randomFn: () => number = Math.random,
): string | null {
  if (files.length === 0) return null;
  if (files.length === 1) return files[0] ?? null;
  const pool = current !== null ? files.filter((file) => file !== current) : files;
  const candidates = pool.length > 0 ? pool : files;
  const index = Math.floor(randomFn() * candidates.length);
  return candidates[Math.min(index, candidates.length - 1)] ?? null;
}

export function cycleBackdropForward(
  files: ReadonlyArray<string>,
  current: string | null,
): string | null {
  if (files.length === 0) return null;
  const currentIndex = current === null ? -1 : files.indexOf(current);
  return files[(currentIndex + 1) % files.length] ?? null;
}

export function cycleBackdropBackward(
  files: ReadonlyArray<string>,
  current: string | null,
): string | null {
  if (files.length === 0) return null;
  const currentIndex = current === null ? -1 : files.indexOf(current);
  const nextIndex = currentIndex <= 0 ? files.length - 1 : currentIndex - 1;
  return files[nextIndex] ?? null;
}

export const useBackdropStore = create<BackdropState>(() => ({
  files: [],
  activeFile: null,
  enabled: readPersistedEnabled(),
  loaded: false,
}));

let loadingController: AbortController | null = null;
let appliedObjectUrl: string | null = null;
let appliedImageKey: string | null = null;
let listRequestController: AbortController | null = null;

function setDocumentBackdrop(nextObjectUrl: string | null): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (nextObjectUrl === null) {
    root.style.removeProperty(BACKDROP_CSS_VARIABLE);
    root.removeAttribute(BACKDROP_ACTIVE_ATTRIBUTE);
  } else {
    root.style.setProperty(BACKDROP_CSS_VARIABLE, `url("${nextObjectUrl}")`);
    root.setAttribute(BACKDROP_ACTIVE_ATTRIBUTE, "true");
  }
  if (appliedObjectUrl !== null) {
    URL.revokeObjectURL(appliedObjectUrl);
  }
  appliedObjectUrl = nextObjectUrl;
}

function resolveLocalConnection(): {
  readonly baseUrl: string;
  readonly headers: Record<string, string>;
} | null {
  const environmentId = appAtomRegistry.get(localEnvironmentIdAtom);
  if (environmentId === null) return null;
  const connection = appAtomRegistry.get(
    environmentSession.preparedConnectionValueAtom(environmentId),
  );
  if (connection._tag === "None") return null;
  const headers: Record<string, string> = {};
  if (connection.value.httpAuthorization?._tag === "Bearer") {
    headers.Authorization = `Bearer ${connection.value.httpAuthorization.token}`;
  }
  return {
    baseUrl: connection.value.httpBaseUrl,
    headers,
  };
}

async function applyActiveBackdropFile(file: string | null): Promise<void> {
  if (typeof document === "undefined") return;
  if (file === null) {
    loadingController?.abort();
    loadingController = null;
    appliedImageKey = null;
    setDocumentBackdrop(null);
    return;
  }
  const connection = resolveLocalConnection();
  if (connection === null) return;
  const imageKey = `${connection.baseUrl}|${file}`;
  if (imageKey === appliedImageKey) return;
  loadingController?.abort();
  const controller = new AbortController();
  loadingController = controller;
  const url = resolveAssetUrl(
    connection.baseUrl,
    `${BACKDROP_FILE_PATH_PREFIX}${encodeURIComponent(file)}`,
  );
  if (url === null) return;
  try {
    const response = await fetch(url, {
      headers: connection.headers,
      credentials: "include",
      signal: controller.signal,
    });
    if (!response.ok || controller.signal.aborted) return;
    const blob = await response.blob();
    if (controller.signal.aborted || !blob.type.startsWith("image/")) return;
    const objectUrl = URL.createObjectURL(blob);
    appliedImageKey = imageKey;
    loadingController = null;
    setDocumentBackdrop(objectUrl);
  } catch {
    // Aborted or offline; leave current backdrop undisturbed.
  }
}

export async function refreshBackdropFiles(): Promise<ReadonlyArray<string>> {
  const connection = resolveLocalConnection();
  if (connection === null) return useBackdropStore.getState().files;
  const url = resolveAssetUrl(connection.baseUrl, BACKDROPS_LIST_PATH);
  if (url === null) return useBackdropStore.getState().files;
  listRequestController?.abort();
  const controller = new AbortController();
  listRequestController = controller;
  try {
    const response = await fetch(url, {
      headers: connection.headers,
      credentials: "include",
      signal: controller.signal,
    });
    if (!response.ok || controller.signal.aborted) return useBackdropStore.getState().files;
    const data = (await response.json()) as { files?: unknown };
    const files = Array.isArray(data.files)
      ? data.files.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
      : [];
    const current = useBackdropStore.getState();
    let nextActive = current.activeFile;
    if (!current.enabled || files.length === 0) {
      nextActive = null;
    } else if (nextActive === null || !files.includes(nextActive)) {
      // Match WezTerm's `backdrops:set_files():random()` on startup.
      nextActive = pickRandomBackdrop(files, current.activeFile);
    }
    useBackdropStore.setState({ files, activeFile: nextActive, loaded: true });
    void applyActiveBackdropFile(nextActive);
    return files;
  } catch {
    return useBackdropStore.getState().files;
  }
}

export function selectBackdropFile(file: string | null): string | null {
  const enabled = file !== null;
  writePersistedEnabled(enabled);
  useBackdropStore.setState({ activeFile: file, enabled });
  void applyActiveBackdropFile(file);
  return file;
}

export function selectRandomBackdrop(): string | null {
  const { files, activeFile } = useBackdropStore.getState();
  const next = pickRandomBackdrop(files, activeFile);
  if (next === null) return null;
  return selectBackdropFile(next);
}

export function selectNextBackdrop(): string | null {
  const { files, activeFile } = useBackdropStore.getState();
  const next = cycleBackdropForward(files, activeFile);
  if (next === null) return null;
  return selectBackdropFile(next);
}

export function selectPreviousBackdrop(): string | null {
  const { files, activeFile } = useBackdropStore.getState();
  const next = cycleBackdropBackward(files, activeFile);
  if (next === null) return null;
  return selectBackdropFile(next);
}

export function startBackdrops(): () => void {
  let unsubscribeConnection: (() => void) | null = null;
  let subscribedEnvId: EnvironmentId | null = null;

  const syncConnection = () => {
    const envId = appAtomRegistry.get(localEnvironmentIdAtom);
    if (envId !== subscribedEnvId) {
      unsubscribeConnection?.();
      unsubscribeConnection = null;
      subscribedEnvId = envId;
      if (envId !== null) {
        unsubscribeConnection = subscribeAtomChanges(
          environmentSession.preparedConnectionValueAtom(envId),
          () => {
            void refreshBackdropFiles();
          },
        );
      }
    }
    void refreshBackdropFiles();
  };

  const unsubscribeEnv = subscribeAtomChanges(localEnvironmentIdAtom, syncConnection);
  syncConnection();

  return () => {
    unsubscribeEnv();
    unsubscribeConnection?.();
    listRequestController?.abort();
    listRequestController = null;
    loadingController?.abort();
    loadingController = null;
    appliedImageKey = null;
    setDocumentBackdrop(null);
  };
}
