import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import { consumeAuthParamsFromUrl } from './api/client';
import { isTauriRuntime } from './api/tauriBridge';
import { App } from './App';
import { DynamicIslandView } from './components/DynamicIslandView';

const isIslandView =
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).get('view') === 'island';

if (isIslandView) {
  document.documentElement.classList.add('island-body');
  document.body.classList.add('island-body');
  const savedTheme = localStorage.getItem('callega_theme');
  document.documentElement.setAttribute('data-theme', savedTheme === 'light' ? 'light' : 'dark');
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
