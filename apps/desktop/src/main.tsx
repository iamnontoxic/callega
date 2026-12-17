import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import { consumeAuthParamsFromUrl } from './api/client';
import { isTauriRuntime } from './api/tauriBridge';
import { App } from './App';
import { DynamicIslandView } from './components/DynamicIslandView';

const DARK_THEME_COLOR = '#0A0B0D';
const LIGHT_THEME_COLOR = '#F6F6F7';

function readSavedTheme(): 'dark' | 'light' {
  try {
    return localStorage.getItem('callega_theme') === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

function syncThemeColorMeta(): void {
  const meta = document.getElementById('callega-theme-color');
  if (!meta) return;
  const isLight = document.documentElement.getAttribute('data-theme') === 'light';
  meta.setAttribute('content', isLight ? LIGHT_THEME_COLOR : DARK_THEME_COLOR);
}

const isIslandView =
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).get('view') === 'island';

if (isIslandView) {
  document.documentElement.classList.add('island-body');
  document.body.classList.add('island-body');
  document.documentElement.setAttribute('data-theme', readSavedTheme());
}

syncThemeColorMeta();

if (!isIslandView && typeof MutationObserver !== 'undefined') {
  const observer = new MutationObserver(() => {
    syncThemeColorMeta();
  });
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  });
}

// 1. Consume ?token=<bearer> (and optional ?daemon=<url>) -> localStorage, strip from URL
if (!isIslandView) {
  consumeAuthParamsFromUrl();
}

// 2. Progressive Telegram Mini App support
interface TelegramWebAppLike {
  ready?: () => void;
  expand?: () => void;
}
const tgWebApp = (window as unknown as { Telegram?: { WebApp?: TelegramWebAppLike } }).Telegram
  ?.WebApp;
if (tgWebApp) {
  try {
    tgWebApp.ready?.();
    tgWebApp.expand?.();
  } catch {
    // Ignore outside Telegram
  }
}

// 3. Register PWA service worker outside Tauri webview
if (!isIslandView && !isTauriRuntime() && 'serviceWorker' in navigator && window.isSecureContext) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // Non-fatal in local dev
    });
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {isIslandView ? <DynamicIslandView /> : <App />}
  </StrictMode>,
);
