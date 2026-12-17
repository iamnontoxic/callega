# Wave 2 Shared Interface Contract (Zero-Conflict Parallel Implementation)

> Frozen cross-lane contract for the 7 parallel Wave-2 subagents. Follow these exact exports, prop shapes, CSS variables, and wire field names so all lanes compile together cleanly on the first pass.

---

## 1. Python <-> Rust Wire & Protocol Contract (W2-1 <-> W2-2)

- `virtual_camera_avatar: bool` (default `true`):
  - Rust `crates/callega-protocol/src/bot_profile.rs` (`BotProfile`): `#[serde(default = "default_true")] pub virtual_camera_avatar: bool`
  - Rust `crates/callega-protocol/src/ipc.rs` (`WorkerCommand::Join`): `#[serde(default = "default_true")] pub virtual_camera_avatar: bool`
  - Rust `crates/callega-daemon/src/supervisor.rs` (`JoinMeetingRequest`): `#[serde(default)] pub virtual_camera_avatar: Option<bool>` -> resolves `req.virtual_camera_avatar.unwrap_or(profile.virtual_camera_avatar)`
  - Rust `crates/callega-daemon/src/api/routes_meetings.rs`: reject `req.virtual_camera_avatar.is_some()` on scoped Hermes bindings alongside other overrides
  - Python `packages/callega-core/src/callega_core/models.py`:
    - `MeetingConfig`: `virtual_camera_avatar: bool = True`
    - `JoinCommand` (`extra="forbid"`): `virtual_camera_avatar: bool = True`
    - `BotStatus`: `camera_avatar_active: bool = False`
- `MeetingSummary` enrichment (`crates/callega-protocol/src/summary.rs` & `crates/callega-daemon/src/summary.rs`):
  - Add structs `SummaryChapter { title: String, summary: String, start_ms: u64, source_utterance_id: Option<u64> }`, `DecisionItem { text: String, owner: Option<String>, source_utterance_id: Option<u64> }`, `SummaryQuote { speaker: String, text: String, start_ms: u64, source_utterance_id: Option<u64> }`
  - On `MeetingSummary`, add with `#[serde(default, skip_serializing_if = "Vec::is_empty")]`:
    - `pub chapters: Vec<SummaryChapter>`
    - `pub decisions_detailed: Vec<DecisionItem>`
    - `pub notable_quotes: Vec<SummaryQuote>`
  - Preserve 100% backward compatibility with existing SQLite rows and `legacy_summary_preserves_sections_without_claiming_provenance`.

---

## 2. Frontend Shared TypeScript Contract (W2-3, W2-4, W2-5, W2-6, W2-7)

### 2.1 `apps/desktop/src/utils/useFocusTrap.ts` (Owned by W2-3, imported by W2-5, W2-6, W2-7)
```ts
import type { RefObject } from 'react';

export interface UseFocusTrapOptions {
  onClose?: () => void;
  returnFocusTo?: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
}

export function useFocusTrap(
  containerRef: RefObject<HTMLElement | null>,
  isOpen: boolean,
  options?: UseFocusTrapOptions,
): void;
```
- Must store `onClose` in a ref so parent re-renders (e.g. toggling theme) NEVER re-focus or reset focus.
- Must move initial focus inside container on `false -> true`, trap `Tab`/`Shift+Tab`, trigger `onClose` on `Escape`, and restore focus to `returnFocusTo?.current ?? prevActive` on `true -> false`.

### 2.2 `apps/desktop/src/utils/botAvatar.ts` & `apps/desktop/src/components/BotAvatar.tsx` (Owned by W2-3)
- Extend `BotAvatarPhase`:
  `export type BotAvatarPhase = 'idle' | 'recording' | 'listening' | 'speaking' | 'thinking' | 'error';`
- Extend `BotAvatarProps` with optional `audioLevel?: number` (`0..1`, drives `--bot-energy` CSS var).
- Preserve ALL existing exports in `utils/botAvatar.ts` and `BotAvatar.tsx`.

### 2.3 `apps/desktop/src/api/types.ts` (Owned by W2-4)
- Add exported interfaces:
  ```ts
  export interface SummaryChapter {
    title: string;
    summary?: string;
    start_ms: number;
    source_utterance_id?: number | null;
  }
  export interface DecisionItem {
    text: string;
    owner?: string | null;
    source_utterance_id?: number | null;
  }
  export interface SummaryQuote {
    speaker: string;
    text: string;
    start_ms: number;
    source_utterance_id?: number | null;
  }
  ```
- On `MeetingSummary`: add optional `chapters?: SummaryChapter[]`, `decisions_detailed?: DecisionItem[]`, `notable_quotes?: SummaryQuote[]`.
- On `BotProfile`: add optional `virtual_camera_avatar?: boolean`.
- On `JoinMeetingRequest`: add optional `virtual_camera_avatar?: boolean`.
- On `BotFarmStatus`: add optional `camera_avatar_active?: boolean`.
- Preserve ALL existing exported types and fields unchanged.

### 2.4 Component Prop Extensions (All NEW props MUST be optional `?:`)
- **`TopHeader.tsx` (W2-3, called by `App.tsx` W2-4):** keep all existing props; add optional `onOpenCommandPalette?: () => void`.
- **`FarmWorkspace.tsx` (W2-5, called by `App.tsx` W2-4):** keep all existing props; add optional:
  - `loadingMeetingId?: string | null`
  - `speakerLevelsByMeeting?: Record<string, SpeakerLevel[]>`
  - `onSearchTranscripts?: (query: string) => Promise<TranscriptSearchHit[]>`
  - `commandPaletteOpen?: boolean`
  - `onCommandPaletteOpenChange?: (open: boolean) => void`
- **`SettingsDrawer.tsx` (W2-7, called by `App.tsx` W2-4):** keep all existing props; add optional:
  - `demoPreviewActive?: boolean`
  - `onLoadMcpSnippets?: () => Promise<McpSnippetsResponse>`
  - `onListAudit?: () => Promise<AuditEntry[]>`
- **`DictationWidget.tsx` (W2-7, called by `App.tsx` W2-4):** keep all existing props; add optional:
  - `detailViewOpen?: boolean`
  - `onOpenSpeechSettings?: () => void`
- **`BotCreatorModal.tsx` & `BotSettingsModal.tsx` (W2-6, called by `FarmWorkspace.tsx` W2-5):** keep all existing props; add optional `returnFocusTo?: RefObject<HTMLElement | null>`.

### 2.5 CSS Layer & Token Contract (`apps/desktop/src/styles/tokens.css`, Owned by W2-3)
- Keep `@import "tailwindcss";` at line 1.
- Wrap element resets (`*`, `html`, `body`, `:focus-visible`) in `@layer base { ... }`.
- Wrap all component primitives (`.btn-*`, `.icon-btn`, `.danger-icon`, `.input-field`, `.v2-*`, `.v3-*`, `.v4-*`, `.island-*`, `.chat-*`) in `@layer components { ... }` so Tailwind utility classes (`h-7`, `w-9`, `rounded-full`, `px-3`) ALWAYS override cleanly without `!` hacks.
- Provide CSS variables in BOTH dark and light themes: `--focus-ring`, `--shadow-card`, `--shadow-drawer`, `--bg-mica`, `--bg-panel`, `--bg-surface`, `--bg-elevated`, `--text-primary`, `--text-secondary`, `--text-muted`, `--status-live-dot/text/bg/border`, `--status-warn-dot/text/bg/border`, `--status-danger-dot/text/bg/border`.
- Provide `.utterance-flash-ring` animation (1.8s smooth highlight for timestamp jump) and `@media (prefers-reduced-motion: reduce)`.

---

## 3. Strict Disjoint File Ownership (Wave 2)

- **W2-1 (`impl-python-avatar`):** `packages/callega-core/**`
- **W2-2 (`impl-rust-protocol`):** `crates/callega-protocol/**`, `crates/callega-daemon/**`
- **W2-3 (`impl-ui-design-chrome`):** `apps/desktop/index.html`, `apps/desktop/src/main.tsx`, `apps/desktop/src/styles/tokens.css`, `apps/desktop/src/components/{TopHeader,CallegaLogo,BotAvatar}.tsx`, `apps/desktop/src/utils/{botAvatar,useFocusTrap}.ts`
- **W2-4 (`impl-ui-state-api`):** `apps/desktop/src/App.tsx`, `apps/desktop/src/api/{client,tauriBridge,types}.ts`, `apps/desktop/src/data/demoData.ts`, `apps/desktop/src/utils/{audioFeedback,dictationHotkeys,urlValidation}.ts`
- **W2-5 (`impl-ui-workspace-notes`):** `apps/desktop/src/components/{FarmWorkspace,MeetingDetailView,AiBriefingView,ExportShareMenu,LivePresenceHeader,MeetingCommandPalette}.tsx`, `apps/desktop/src/utils/{briefingEnricher,exportShare}.ts`, delete `apps/desktop/src/components/HistoryAuditView.tsx`
- **W2-6 (`impl-ui-bots-voice`):** `apps/desktop/src/components/{BotCreatorModal,BotSettingsModal,VoiceModeEditor}.tsx`, `apps/desktop/src/utils/voicePresets.ts`, delete `apps/desktop/src/components/BotProfilesView.tsx`
- **W2-7 (`impl-ui-settings-island`):** `apps/desktop/src/components/{SettingsDrawer,DictationWidget,DynamicIslandView}.tsx`, `apps/desktop/src/utils/qrSvg.ts`
