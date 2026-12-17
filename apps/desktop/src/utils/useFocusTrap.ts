import { useEffect, useRef, type RefObject } from 'react';

export interface UseFocusTrapOptions {
  onClose?: () => void;
  returnFocusTo?: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(', ');

// Track active focus traps so nested dialogs delegate Escape/Tab to the topmost layer only.
const activeTrapStack: symbol[] = [];

function isFocusableVisible(el: HTMLElement): boolean {
  if (el.hasAttribute('disabled')) return false;
  if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  return el.getClientRects().length > 0;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return candidates.filter(isFocusableVisible);
}

function restoreElementFocus(target: HTMLElement | null): void {
  if (!target || !target.isConnected || typeof target.focus !== 'function') return;
  try {
    target.focus({ preventScroll: true });
  } catch {
    target.focus();
  }
}

export function useFocusTrap(
  containerRef: RefObject<HTMLElement | null>,
  isOpen: boolean,
  options?: UseFocusTrapOptions,
): void {
  const onCloseRef = useRef<(() => void) | undefined>(options?.onClose);
  const returnFocusToRef = useRef<RefObject<HTMLElement | null> | undefined>(options?.returnFocusTo);
  const initialFocusRefRef = useRef<RefObject<HTMLElement | null> | undefined>(
    options?.initialFocusRef,
  );

  // Keep latest callbacks/refs without re-triggering the effect on parent re-renders (e.g. theme toggle).
  onCloseRef.current = options?.onClose;
  returnFocusToRef.current = options?.returnFocusTo;
  initialFocusRefRef.current = options?.initialFocusRef;

  const prevActiveRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (!isOpen) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        const target = returnFocusToRef.current?.current ?? prevActiveRef.current;
        prevActiveRef.current = null;
        restoreElementFocus(target);
      }
      return;
    }

    const trapId = Symbol('focus-trap');
    activeTrapStack.push(trapId);

    // Capture previous focus only on false -> true transition.
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      prevActiveRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }

    const moveInitialFocus = () => {
      const container = containerRef.current;
      if (!container) return;

      const preferred = initialFocusRefRef.current?.current;
      if (preferred && preferred.isConnected && isFocusableVisible(preferred)) {
        restoreElementFocus(preferred);
        return;
      }

      if (document.activeElement && container.contains(document.activeElement)) {
        return;
      }

      const focusables = getFocusableElements(container);
      if (focusables.length > 0) {
        restoreElementFocus(focusables[0]);
        return;
      }

      if (!container.hasAttribute('tabindex')) {
        container.setAttribute('tabindex', '-1');
      }
      restoreElementFocus(container);
    };

    moveInitialFocus();

    const handleKeyDown = (event: KeyboardEvent) => {
      // Only the topmost trap handles keyboard navigation.
      if (activeTrapStack[activeTrapStack.length - 1] !== trapId) return;

      if (event.key === 'Escape') {
        if (event.defaultPrevented) return;
        const close = onCloseRef.current;
        if (close) {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
        return;
      }

      if (event.key !== 'Tab') return;
      const container = containerRef.current;
      if (!container) return;

      const focusables = getFocusableElements(container);
      if (focusables.length === 0) {
        event.preventDefault();
        if (!container.hasAttribute('tabindex')) {
          container.setAttribute('tabindex', '-1');
        }
        restoreElementFocus(container);
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;

      if (!active || !container.contains(active)) {
        event.preventDefault();
        restoreElementFocus(event.shiftKey ? last : first);
        return;
      }

      if (event.shiftKey) {
        if (active === first || active === container) {
          event.preventDefault();
          restoreElementFocus(last);
        }
      } else if (active === last) {
        event.preventDefault();
        restoreElementFocus(first);
      }
    };

    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      const idx = activeTrapStack.lastIndexOf(trapId);
      if (idx !== -1) {
        activeTrapStack.splice(idx, 1);
      }
    };
  }, [isOpen, containerRef]);

  // Restore focus if the component unmounts while the trap is still open.
  useEffect(() => {
    return () => {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        const target = returnFocusToRef.current?.current ?? prevActiveRef.current;
        prevActiveRef.current = null;
        restoreElementFocus(target);
      }
    };
  }, []);
}
