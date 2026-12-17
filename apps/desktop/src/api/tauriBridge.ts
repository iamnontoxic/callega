import type {
  DictationConfigureRequest,
  DictationPrereqsReport,
  DictationSnapshot,
  DictationStateEvent,
  IslandMode,
  IslandState,
} from './types';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function invokeTauri<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const mod = await import('@tauri-apps/api/core');
  return mod.invoke<T>(cmd, args);
}

export async function copyTextUniversal(text: string): Promise<boolean> {
  if (isTauriRuntime()) {
    try {
      return await invokeTauri<boolean>('copy_text', { text });
    } catch {
      // fallback ниже
    }
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fallback ниже
    }
  }
  if (typeof document === 'undefined') return false;
  const prevActive =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  let ta: HTMLTextAreaElement | null = null;
  try {
    ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'true');
    ta.setAttribute('aria-hidden', 'true');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '0';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    if (ta && ta.parentNode) {
      ta.parentNode.removeChild(ta);
    }
    if (prevActive && prevActive.isConnected) {
      try {
        prevActive.focus({ preventScroll: true });
      } catch {
        // ignore focus restore failure
      }
    }
  }
}

export async function openDataDir(): Promise<{ ok: boolean; path?: string; error?: string }> {
  if (!isTauriRuntime()) {
    return {
      ok: false,
      error: 'Открытие системной папки доступно только в десктопном окне Tauri.',
    };
  }
  try {
    const path = await invokeTauri<string>('open_data_dir');
    return { ok: true, path };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function dictationGet(): Promise<DictationSnapshot | null> {
  if (!isTauriRuntime()) return null;
  return invokeTauri<DictationSnapshot>('dictation_get');
}

export async function dictationConfigure(
  req: DictationConfigureRequest,
): Promise<DictationSnapshot> {
  return invokeTauri<DictationSnapshot>('dictation_configure', { req });
}

export async function dictationStart(): Promise<{ sessionId: string }> {
  return invokeTauri<{ sessionId: string }>('dictation_start');
}

export async function dictationStop(sessionId?: string | null): Promise<boolean> {
  return invokeTauri<boolean>('dictation_stop', { sessionId: sessionId ?? null });
}

export async function dictationCancel(sessionId?: string | null): Promise<boolean> {
  return invokeTauri<boolean>('dictation_cancel', { sessionId: sessionId ?? null });
}

export async function dictationRetryCopy(sessionId?: string | null): Promise<boolean> {
  return invokeTauri<boolean>('dictation_retry_copy', { sessionId: sessionId ?? null });
}

export async function dictationDiscardPending(sessionId?: string | null): Promise<boolean> {
  return invokeTauri<boolean>('dictation_discard_pending', { sessionId: sessionId ?? null });
}

export async function dictationCheckPrereqs(): Promise<DictationPrereqsReport | null> {
  if (!isTauriRuntime()) return null;
  return invokeTauri<DictationPrereqsReport>('dictation_check_prereqs');
}

export async function openWindowsMicSettings(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    return await invokeTauri<boolean>('open_windows_mic_settings');
  } catch {
    return false;
  }
}

export async function listenDictationState(
  handler: (event: DictationStateEvent) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  const mod = await import('@tauri-apps/api/event');
  const unlistenPrimary = await mod.listen<DictationStateEvent>('dictation://state', (ev) => {
    if (ev.payload) {
      handler(ev.payload);
    }
  });
  const unlistenAlias = await mod.listen<DictationStateEvent>('callega://dictation-state', (ev) => {
    if (ev.payload) {
      handler(ev.payload);
    }
  });
  return () => {
    unlistenPrimary();
    unlistenAlias();
  };
}

// ── Dynamic Island (Tauri v2 floating overlay) ───────────────────

const DEFAULT_ISLAND_STATE: IslandState = {
  visible: false,
  mode: 'collapsed',
  exclude_from_capture: false,
  capture_exclusion_supported: false,
};

export async function islandGetState(): Promise<IslandState> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_ISLAND_STATE };
  }
  try {
    return await invokeTauri<IslandState>('island_get_state');
  } catch {
    return { ...DEFAULT_ISLAND_STATE };
  }
}

export async function islandSetVisible(visible: boolean): Promise<IslandState | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  try {
    const res = await invokeTauri<IslandState | void>('island_set_visible', { visible });
    return res ?? null;
  } catch {
    return null;
  }
}

export async function islandSetMode(mode: IslandMode): Promise<IslandState | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  try {
    const res = await invokeTauri<IslandState | void>('island_set_mode', { mode });
    return res ?? null;
  } catch {
    return null;
  }
}

export async function islandSetExcludeCapture(exclude: boolean): Promise<IslandState | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  try {
    const res = await invokeTauri<IslandState | void>('island_set_exclude_capture', { exclude });
    return res ?? null;
  } catch {
    return null;
  }
}

export async function islandFocusMain(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  try {
    await invokeTauri<void>('island_focus_main');
  } catch {
    // ignore outside Tauri or if command unavailable
  }
}

export async function listenIslandState(
  cb: (state: IslandState) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  try {
    const mod = await import('@tauri-apps/api/event');
    const unlisten = await mod.listen<IslandState>('callega://island-state', (ev) => {
      if (ev.payload) {
        cb(ev.payload);
      }
    });
    return unlisten;
  } catch {
    return () => {};
  }
}
