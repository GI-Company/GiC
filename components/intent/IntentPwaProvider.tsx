'use client';

import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
};

type IntentPwaContextValue = {
  installed: boolean;
  installAvailable: boolean;
  iosInstallHint: boolean;
  updateAvailable: boolean;
  install: () => Promise<void>;
  applyUpdate: () => void;
  checkForUpdate: () => Promise<void>;
};

const IntentPwaContext = createContext<IntentPwaContextValue | null>(null);

function detectInstalled() {
  if (typeof window === 'undefined') return false;
  const standaloneMedia = window.matchMedia('(display-mode: standalone)').matches;
  const iosStandalone = Boolean((window.navigator as Navigator & { standalone?: boolean }).standalone);
  return standaloneMedia || iosStandalone;
}

function detectIos() {
  if (typeof navigator === 'undefined') return false;
  return /iphone|ipad|ipod/i.test(navigator.userAgent);
}

export function IntentPwaProvider({ children, version }: { children: ReactNode; version: string }) {
  const installPrompt = useRef<BeforeInstallPromptEvent | null>(null);
  const [hasInstallPrompt, setHasInstallPrompt] = useState(false);
  const [installed, setInstalled] = useState(false);
  const [registration, setRegistration] = useState<ServiceWorkerRegistration | null>(null);
  const requestedWorker = useRef<ServiceWorker | null>(null);
  const [updateAvailable, setUpdateAvailable] = useState(false);

  useEffect(() => {
    setInstalled(detectInstalled());

    const onBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      installPrompt.current = event as BeforeInstallPromptEvent;
      setHasInstallPrompt(true);
    };

    const onInstalled = () => {
      setInstalled(true);
      installPrompt.current = null;
      setHasInstallPrompt(false);
    };

    window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    window.addEventListener('appinstalled', onInstalled);

    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;

    let active = true;
    let controller = navigator.serviceWorker.controller;
    const listeners = new AbortController();
    let interval: number | undefined;
    let currentRegistration: ServiceWorkerRegistration | null = null;

    // An uncontrolled tab can be claimed by a newer build while it is
    // starting up. Ask the claiming worker itself, without fetching a script.
    let closeProbe: (() => void) | undefined;
    const checkClaim = (worker: ServiceWorker) => {
      const channel = new MessageChannel();
      const close = () => {
        window.clearTimeout(timer);
        channel.port1.close();
      };
      const timer = window.setTimeout(close, 5000);
      closeProbe = close;
      channel.port1.onmessage = ({ data }) => {
        close();
        if (active && controller === worker && typeof data === 'string' && data !== version) {
          setUpdateAvailable(true);
        }
      };
      worker.postMessage({ type: 'CHAT_VERSION' }, [channel.port2]);
    };

    const onControllerChange = () => {
      const next = navigator.serviceWorker.controller;
      if (controller === next) return;
      closeProbe?.();
      const previous = controller;
      controller = next;
      const approved = next && next === requestedWorker.current;
      requestedWorker.current = null;
      if (approved) {
        window.location.reload();
        return;
      }
      // First installation claims the page. Another tab can also activate an
      // update. Neither event grants permission to discard this tab's draft.
      if (next && !previous) checkClaim(next);
      else setUpdateAvailable(Boolean(next));
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible' && currentRegistration) {
        void currentRegistration.update().catch(() => undefined);
      }
    };

    navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);
    document.addEventListener('visibilitychange', onVisibility);

    void navigator.serviceWorker.register('/chat-sw.js', { scope: '/intent' })
      .then((nextRegistration) => {
        if (!active) return;
        currentRegistration = nextRegistration;
        setRegistration(nextRegistration);

        if (nextRegistration.waiting && navigator.serviceWorker.controller) {
          setUpdateAvailable(true);
        }

        nextRegistration.addEventListener('updatefound', () => {
          const worker = nextRegistration.installing;
          if (!worker) return;
          worker.addEventListener('statechange', () => {
            if (worker.state === 'installed' && navigator.serviceWorker.controller) {
              setUpdateAvailable(true);
            }
          }, { signal: listeners.signal });
        }, { signal: listeners.signal });

        interval = window.setInterval(() => {
          void nextRegistration.update().catch(() => undefined);
        }, 30 * 60 * 1000);
      })
      .catch(() => {
        // The chat remains fully functional without service-worker support.
      });

    return () => {
      active = false;
      closeProbe?.();
      listeners.abort();
      if (interval) window.clearInterval(interval);
      navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [version]);

  const install = useCallback(async () => {
    const prompt = installPrompt.current;
    if (!prompt) return;
    // The browser offers one use of each event, even if the user dismisses it.
    installPrompt.current = null;
    setHasInstallPrompt(false);
    try {
      await prompt.prompt();
      await prompt.userChoice;
    } catch {
      // A browser can withdraw an offer before it is used.
    }
  }, []);

  const applyUpdate = useCallback(() => {
    const waiting = registration?.waiting;
    if (waiting) {
      requestedWorker.current = waiting;
      waiting.postMessage({ type: 'SKIP_WAITING' });
    } else if (updateAvailable && navigator.serviceWorker.controller) {
      // The new worker is already active because another tab approved it.
      window.location.reload();
    }
  }, [registration, updateAvailable]);

  const checkForUpdate = useCallback(async () => {
    if (!registration) return;
    await registration.update();
    if (registration.waiting && navigator.serviceWorker.controller) {
      setUpdateAvailable(true);
    }
  }, [registration]);

  const value = useMemo<IntentPwaContextValue>(() => ({
    installed,
    installAvailable: hasInstallPrompt && !installed,
    iosInstallHint: detectIos() && !installed && !hasInstallPrompt,
    updateAvailable,
    install,
    applyUpdate,
    checkForUpdate,
  }), [installed, hasInstallPrompt, updateAvailable, install, applyUpdate, checkForUpdate]);

  return (
    <IntentPwaContext.Provider value={value}>
      {children}
      {updateAvailable && (
        <div className="fixed inset-x-3 top-[max(0.75rem,env(safe-area-inset-top))] z-[100] mx-auto flex max-w-xl items-center justify-between gap-3 rounded-2xl border border-blue-200 bg-white px-4 py-3 text-sm shadow-2xl">
          <div className="min-w-0">
            <p className="font-semibold text-slate-950">LooseMouth update available</p>
            <p className="text-xs text-slate-600">Updating reloads this tab and clears unsent text.</p>
          </div>
          <button
            type="button"
            onClick={applyUpdate}
            className="shrink-0 rounded-lg bg-blue-600 px-3 py-2 text-xs font-semibold text-white hover:bg-blue-700"
          >
            Update now
          </button>
        </div>
      )}
    </IntentPwaContext.Provider>
  );
}

export function useIntentPwa() {
  const value = useContext(IntentPwaContext);
  if (!value) throw new Error('useIntentPwa must be used inside IntentPwaProvider.');
  return value;
}
