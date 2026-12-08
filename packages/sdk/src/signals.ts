import type { Disposable, ReadonlySignal, Signal } from './types.js';

interface ObserverRecord {
  run: () => void;
  deps: Set<Set<ObserverRecord>>;
}

let currentObserver: ObserverRecord | null = null;
let batchDepth = 0;
const pendingNotifications = new Set<() => void>();

function flushNotifications(): void {
  if (batchDepth > 0 || pendingNotifications.size === 0) return;
  const queued = [...pendingNotifications];
  pendingNotifications.clear();
  for (const fn of queued) {
    fn();
  }
}

export function batch<T>(fn: () => T): T {
  batchDepth += 1;
  try {
    return fn();
  } finally {
    batchDepth -= 1;
    flushNotifications();
  }
}

export function untrack<T>(fn: () => T): T {
  const prev = currentObserver;
  currentObserver = null;
  try {
    return fn();
  } finally {
    currentObserver = prev;
  }
}

function detachObserver(record: ObserverRecord): void {
  for (const depSet of record.deps) {
    depSet.delete(record);
  }
  record.deps.clear();
}

export function createSignal<T>(initialValue: T): Signal<T> {
  let value = initialValue;
  const observers = new Set<ObserverRecord>();
  const subscribers = new Set<(v: T) => void>();

  const read = (() => {
    if (currentObserver) {
      observers.add(currentObserver);
      currentObserver.deps.add(observers);
    }
    return value;
  }) as Signal<T>;

  read.subscribe = (listener: (v: T) => void): Disposable => {
    subscribers.add(listener);
    return () => {
      subscribers.delete(listener);
    };
  };

  read.set = (next: T | ((prev: T) => T)): T => {
    const resolved = typeof next === 'function' ? (next as (prev: T) => T)(value) : next;
    if (Object.is(resolved, value)) return value;
    value = resolved;
    for (const obs of [...observers]) pendingNotifications.add(obs.run);
    for (const sub of [...subscribers]) pendingNotifications.add(() => sub(value));
    flushNotifications();
    return value;
  };

  return read;
}

export function createEffect(fn: () => void | Disposable): Disposable {
  let cleanup: void | Disposable;
  let active = true;

  const record: ObserverRecord = {
    deps: new Set(),
    run: () => {
      if (!active) return;
      detachObserver(record);
      if (typeof cleanup === 'function') {
        cleanup();
        cleanup = undefined;
      }
      const prev = currentObserver;
      currentObserver = record;
      try {
        cleanup = fn();
      } finally {
        currentObserver = prev;
      }
    },
  };

  record.run();

  return () => {
    active = false;
    detachObserver(record);
    if (typeof cleanup === 'function') {
      cleanup();
      cleanup = undefined;
    }
  };
}

export function createComputed<T>(compute: () => T): ReadonlySignal<T> {
  const sig = createSignal<T>(undefined as T);
  createEffect(() => {
    sig.set(compute());
  });
  return sig;
}
