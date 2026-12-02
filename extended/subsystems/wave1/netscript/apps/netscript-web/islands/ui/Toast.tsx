/**
 * @component Toast
 * @layer 2
 * @depends theme-seed, toast-support
 * @description Redirect-flash notification island for Fresh applications.
 */

import { useEffect, useRef, useState } from 'preact/hooks';
import type { VNode } from 'preact';
import {
  type RegistryToast,
  type RegistryToastType,
  stripToastFromUrl,
} from '../../lib/ui/toast.ts';

interface ToastIslandProps extends Partial<RegistryToast> {
  cleanUrl?: string;
  duration?: number;
}

const TOAST_SYMBOLS: Record<RegistryToastType, string> = {
  success: '◎',
  error: '≠',
  warning: '⟳',
  info: '⊕',
};

const TOAST_LABELS: Record<RegistryToastType, string> = {
  success: 'Success',
  error: 'Error',
  warning: 'Warning',
  info: 'Notice',
};

/**
 * Renders a redirect-flash toast and cleans toast query params from the URL.
 * @param props Toast payload and timing overrides.
 * @returns A hydrated toast notification or `null` when inactive.
 */
export default function Toast(
  { message, title, type = 'info', duration = 4200, cleanUrl }: ToastIslandProps,
): VNode | null {
  const exitTimeoutRef = useRef<ReturnType<typeof setTimeout>>();
  const hideTimeoutRef = useRef<ReturnType<typeof setTimeout>>();
  const urlCleanupTimeoutRef = useRef<ReturnType<typeof setTimeout>>();
  const countdownStartedAtRef = useRef<number>(0);
  const remainingTimeRef = useRef<number>(duration);
  const [visible, setVisible] = useState(Boolean(message));
  const [exiting, setExiting] = useState(false);
  const [instanceKey, setInstanceKey] = useState('');
  const [paused, setPaused] = useState(false);

  const cleanup = () => {
    if (exitTimeoutRef.current) {
      globalThis.clearTimeout(exitTimeoutRef.current);
    }

    if (hideTimeoutRef.current) {
      globalThis.clearTimeout(hideTimeoutRef.current);
    }

    if (urlCleanupTimeoutRef.current) {
      globalThis.clearTimeout(urlCleanupTimeoutRef.current);
    }
  };

  const normalizeBrowserUrl = () => {
    const targetUrl = cleanUrl ?? stripToastFromUrl(new URL(globalThis.location.href));
    let attempts = 0;

    const applyCleanUrl = () => {
      const currentUrl =
        `${globalThis.location.pathname}${globalThis.location.search}${globalThis.location.hash}`;

      if (currentUrl !== targetUrl) {
        globalThis.history.replaceState(globalThis.history.state, '', targetUrl);
      }

      attempts += 1;

      if (attempts < 10) {
        urlCleanupTimeoutRef.current = globalThis.setTimeout(applyCleanUrl, 50);
      }
    };

    applyCleanUrl();
  };

  const dismiss = () => {
    cleanup();
    setExiting(true);
    hideTimeoutRef.current = globalThis.setTimeout(() => setVisible(false), 220);
  };

  const scheduleDismiss = (delay: number) => {
    if (delay <= 0) {
      dismiss();
      return;
    }

    countdownStartedAtRef.current = Date.now();
    exitTimeoutRef.current = globalThis.setTimeout(() => dismiss(), delay);
  };

  const pauseDismiss = () => {
    if (paused || exiting) {
      return;
    }

    if (exitTimeoutRef.current) {
      const elapsed = Date.now() - countdownStartedAtRef.current;
      remainingTimeRef.current = Math.max(remainingTimeRef.current - elapsed, 0);
      globalThis.clearTimeout(exitTimeoutRef.current);
      exitTimeoutRef.current = undefined;
    }

    setPaused(true);
  };

  const resumeDismiss = () => {
    if (!paused || exiting) {
      return;
    }

    setPaused(false);
    scheduleDismiss(remainingTimeRef.current);
  };

  useEffect(() => {
    if (!message) {
      cleanup();
      setVisible(false);
      return;
    }

    cleanup();
    setVisible(true);
    setExiting(false);
    setPaused(false);
    setInstanceKey(globalThis.crypto.randomUUID());
    remainingTimeRef.current = duration;
    normalizeBrowserUrl();
    scheduleDismiss(duration);

    return () => cleanup();
  }, [cleanUrl, duration, message, title, type]);

  if (!message || !visible) {
    return null;
  }

  return (
    <div
      key={instanceKey}
      class={`ns-toast-wrapper ${exiting ? 'ns-toast-exit' : 'ns-toast-enter'}`}
    >
      <div
        class='ns-toast'
        data-type={type}
        data-part='root'
        data-scope='toast'
        data-state={exiting ? 'exiting' : 'rest'}
        onMouseEnter={pauseDismiss}
        onMouseLeave={resumeDismiss}
      >
        <div class='ns-toast__progress-track' data-part='progress-track' data-scope='toast'>
          <div
            class='ns-toast__progress-bar'
            data-part='progress-bar'
            data-scope='toast'
            style={{
              animation: `ns-toast-progress ${duration}ms linear forwards`,
              animationPlayState: paused ? 'paused' : 'running',
            }}
          />
        </div>

        <div class='ns-toast__panel' data-part='panel' data-scope='toast'>
          <div class='ns-toast__header' data-part='header' data-scope='toast'>
            <div class='ns-toast__title-row' data-part='title-row' data-scope='toast'>
              <div class='ns-toast__symbol' data-part='symbol' data-scope='toast'>
                {TOAST_SYMBOLS[type]}
              </div>
              <div class='ns-toast__title-group' data-part='title-group' data-scope='toast'>
                <p class='ns-toast__eyebrow' data-part='eyebrow' data-scope='toast'>
                  {TOAST_LABELS[type]}
                </p>
                <p class='ns-toast__title' data-part='title' data-scope='toast'>
                  {title ?? TOAST_LABELS[type]}
                </p>
              </div>
            </div>

            <button
              type='button'
              aria-label='Dismiss notification'
              class='ns-toast__dismiss'
              data-part='dismiss'
              data-scope='toast'
              onClick={dismiss}
            >
              ×
            </button>
          </div>

          <p class='ns-toast__message' data-part='message' data-scope='toast'>{message}</p>
        </div>
      </div>
    </div>
  );
}
