/**
 * Alerts on this device (Web Push): turning them on and off, the number on the app icon, the tap that opens an alert's
 * stack (public/sw.js shows them), and telling the server what is being looked at. The card is views/PhoneAlerts.tsx.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { PUSH_SWITCHES, type PushState, type PushSwitch } from '@shared/push';
import type { QueueItem, StackRecord } from '@shared/types';
import { api } from '@/lib/api';
import { type Route, toHash } from '@/lib/route';

/** The address this browser was last signed up as: alerts are wanted here, so one the browser lost is made again. */
const MINE = 'quietus_push';
const kept = (): string | null => {
  try {
    return localStorage.getItem(MINE);
  } catch {
    return null;
  }
};
const keep = (v: string | null): void => {
  try {
    if (v === null) localStorage.removeItem(MINE);
    else localStorage.setItem(MINE, v);
  } catch {
    // a private window: this visit only
  }
};

// An iPad says it is a Mac; only the iPad has a touch screen.
const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const BLOCKED = IOS
  ? 'Alerts are off for Quietus on this device. Open the Settings app, then Notifications, then Quietus, and turn on Allow Notifications.'
  : "This browser blocks alerts from Quietus. Allow notifications for this address in the browser's site settings.";

/** Why alerts cannot be turned on here, and what to do about it; null when they can. */
export function pushBlocked(): string | null {
  if (!window.isSecureContext) return 'Phone alerts need an https address, and this page is on plain http. Open Quietus through https (Tailscale Serve or a reverse proxy) and come back here.';
  if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)) {
    return IOS ? 'Add Quietus to your Home Screen first: tap Share, then Add to Home Screen. Open Quietus from its new icon and come back here.' : 'This browser cannot show alerts.';
  }
  return Notification.permission === 'denied' ? BLOCKED : null;
}

let state: PushState | null = null;
const listeners = new Set<() => void>();
const subscribeState = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
export const usePushState = (): PushState | null => useSyncExternalStore(subscribeState, () => state);

function take(s: PushState): PushState {
  state = s;
  for (const fn of listeners) fn();
  // Only an installed app has an icon to number; a browser without the call ignores it.
  if ('setAppBadge' in navigator) void (s.on && s.waiting ? navigator.setAppBadge(s.waiting) : navigator.clearAppBadge()).catch(() => undefined);
  return s;
}

const words = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const bytes = (key: string) => Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
function madeFor(sub: PushSubscription, key: string): boolean {
  const own = new Uint8Array(sub.options.applicationServerKey ?? new ArrayBuffer(0));
  const want = bytes(key);
  return own.length === want.length && own.every((b, i) => b === want[i]);
}
/** This browser's subscription, if it has one. Never starts the service worker, so a page without alerts has none. */
const current = async () => (await (await navigator.serviceWorker.getRegistration('/'))?.pushManager.getSubscription()) ?? null;

async function subscribe(): Promise<void> {
  const known = state ?? take(await api.push('state', {}));
  await navigator.serviceWorker.register('/sw.js');
  const { pushManager } = await navigator.serviceWorker.ready;
  const old = await pushManager.getSubscription();
  // One made for another key, or one the server has dropped, would take no alerts: only a new one does.
  if (old && (!known.on || !madeFor(old, known.key))) await old.unsubscribe();
  const sub = await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(known.key) });
  const { p256dh = '', auth = '' } = sub.toJSON().keys ?? {};
  take(await api.push('save', { endpoint: sub.endpoint, keys: { p256dh, auth }, replaces: kept() ?? undefined }));
  keep(sub.endpoint);
}

/** Call it inside the tap: iOS asks its question only there, so nothing may be waited for before it. Answers what went wrong, or null. */
export async function turnOn(): Promise<string | null> {
  const said = await Notification.requestPermission();
  if (said !== 'granted') return said === 'denied' ? BLOCKED : 'Alerts stay off until you allow them.';
  try {
    await subscribe();
    return null;
  } catch (err) {
    return `This device could not sign up for alerts: ${words(err)}`;
  }
}

/** Off here and on the server. With the server out of reach the browser still drops its address, and the next alert finds it gone. */
export async function turnOff(): Promise<string | null> {
  const endpoint = kept();
  if (!endpoint) return null;
  let bad: string | null = null;
  try {
    take(await api.push('off', { endpoint }));
  } catch (err) {
    bad = words(err);
  }
  await current().then((sub) => sub?.unsubscribe()).catch(() => undefined);
  keep(null);
  if (state?.on) take({ ...state, on: false });
  return bad;
}

/** Signed out: the next person here starts with nothing of this session. */
export const forgetPush = (): void => {
  state = null;
  if ('clearAppBadge' in navigator) void navigator.clearAppBadge().catch(() => undefined);
};

export async function setSwitch(which: PushSwitch, on: boolean): Promise<string | null> {
  try {
    take(await api.push('save', { endpoint: kept() ?? '', [which]: on }));
    return null;
  } catch (err) {
    return words(err);
  }
}

export async function testPush(): Promise<string | null> {
  try {
    await api.push('test', { endpoint: kept() ?? '' });
    return null;
  } catch (err) {
    return words(err);
  }
}

let reading: Promise<void> | null = null;
/** The server's word on this browser. A subscription the browser changed or lost is made again with no question, since the owner already said yes here. */
export function readPush(): Promise<void> {
  reading ??= (async () => {
    const mine = kept();
    const sub = mine ? await current() : null;
    const s = take(await api.push('state', { endpoint: sub?.endpoint ?? mine ?? undefined }));
    if (mine && Notification.permission === 'granted' && (!s.on || !sub || sub.endpoint !== mine || !madeFor(sub, s.key))) await subscribe();
  })().finally(() => {
    reading = null;
  });
  return reading;
}

/** A window left open with nobody at it must not keep an alert from the phone. */
const AT_IT_MS = 60_000;
let touched = Date.now();
if (typeof window !== 'undefined') {
  for (const e of ['pointermove', 'pointerdown', 'keydown', 'wheel', 'focus']) window.addEventListener(e, () => void (touched = Date.now()), { passive: true });
}

export function usePush(signedIn: boolean, route: Route, stacks: StackRecord[], queue: QueueItem[]): void {
  // What waits, as this page counts it: when it changes, the icon's number is read again.
  const waits =
    queue.filter((q) => q.status === 'escalated').length +
    stacks.reduce((n, s) => n + (s.hold ? 1 : 0) + (s.pendingUpdates ?? []).filter((p) => p.recipeHold?.wayOut.includes('click')).length, 0);

  // Always on, signed in or not: a tap on an alert first signs you in, then shows the stack.
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const tapped = (e: MessageEvent<{ quietusOpen?: unknown } | null>) => {
      const stack = e.data?.quietusOpen;
      // As a link would: a stack with unsaved edits is asked about first.
      if (typeof stack === 'string') location.hash = toHash({ machine: null, view: 'stacks', stack, tab: 'policy' });
    };
    navigator.serviceWorker.addEventListener('message', tapped);
    return () => navigator.serviceWorker.removeEventListener('message', tapped);
  }, []);

  useEffect(() => {
    if (!signedIn || pushBlocked()) return;
    const read = () => {
      if (!document.hidden && kept()) void readPush().catch(() => undefined);
    };
    read();
    document.addEventListener('visibilitychange', read);
    return () => document.removeEventListener('visibilitychange', read);
  }, [signedIn, waits]);

  // Said again whenever the data changes: what raised an alert also wakes this page, so a look comes after it.
  // Alerts here are about this Quietus's own apps: a look at another machine's is no look at them.
  const shows = route.machine ? null : route.view === 'stacks' ? route.stack : route.view === 'overview' || route.view === 'queue' ? '*' : null;
  useEffect(() => {
    if (!signedIn || !shows) return;
    const look = () => {
      if (document.hasFocus() && Date.now() - touched < AT_IT_MS) void api.push('look', { what: shows }).catch(() => undefined);
    };
    look();
    window.addEventListener('focus', look);
    return () => window.removeEventListener('focus', look);
  }, [signedIn, shows, stacks, queue]);
}

export const SWITCH_NAMES = Object.keys(PUSH_SWITCHES) as PushSwitch[];
