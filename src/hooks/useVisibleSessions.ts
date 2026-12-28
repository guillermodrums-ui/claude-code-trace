import { useCallback, useEffect, useRef, useState } from "react";

interface Options {
  /** Time to wait after a visibility change before firing `onChange` (ms). */
  debounceMs?: number;
  /** Periodic re-emit interval while visible set is non-empty (ms). 0 disables. */
  heartbeatMs?: number;
}

/**
 * Track which session cards are visible in the picker viewport via
 * IntersectionObserver. Returns a `register(path)` factory that produces a
 * callback ref to attach to each card.
 *
 * `onChange` fires (debounced) when the visible set changes, and again on a
 * periodic heartbeat while any cards remain visible — that's the cue the
 * caller uses to re-fetch fresh session info for what the user is looking at.
 *
 * Implementation note: the observer is created lazily in a `useState`
 * initializer so it exists during the commit phase when card refs are first
 * attached, not later in a `useEffect`. Otherwise the very first batch of
 * cards never gets observed.
 *
 * React detaches and re-attaches a callback ref on every render that hands it a new
 * function, which is every render for a list of cards. That is not a visibility change:
 * a card counts as gone only if it is still detached once the commit is over. Treating the
 * re-attach as one made each refresh re-observe every card, which fired `onChange`, which
 * refreshed again — a loop that never went idle.
 */
export function useVisibleSessions(
  onChange: (paths: string[]) => void,
  { debounceMs = 150, heartbeatMs = 2000 }: Options = {},
) {
  const visibleRef = useRef<Set<string>>(new Set());
  const elsRef = useRef<Map<string, Element>>(new Map());
  /** Paths whose ref was detached during the current commit. */
  const detachedRef = useRef<Set<string>>(new Set());
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handlerRef = useRef(onChange);
  const debounceMsRef = useRef(debounceMs);
  // Refresh after commit rather than during render — writing a ref while rendering is
  // unsafe under concurrent rendering. Both are only read from the IntersectionObserver
  // callback and its debounce timer, neither of which can run before the commit.
  useEffect(() => {
    handlerRef.current = onChange;
    debounceMsRef.current = debounceMs;
  });

  // The initializer runs during render, but it only *closes over* the refs below; every
  // read happens inside the IntersectionObserver callback and its debounce timer, neither
  // of which can fire before the commit. The observer has to be built here rather than in
  // an effect so it exists when card refs first attach (see the note above the hook), so
  // the ref capture is deliberate rather than an oversight.
  // oxlint-disable-next-line react/refs
  const [observer] = useState<IntersectionObserver | null>(() => {
    if (typeof IntersectionObserver === "undefined") return null;
    return new IntersectionObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        const path = (entry.target as HTMLElement).dataset.path;
        if (!path) continue;
        if (entry.isIntersecting) {
          if (!visibleRef.current.has(path)) {
            visibleRef.current.add(path);
            changed = true;
          }
        } else if (visibleRef.current.has(path)) {
          visibleRef.current.delete(path);
          changed = true;
        }
      }
      if (!changed) return;
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = setTimeout(() => {
        handlerRef.current(Array.from(visibleRef.current));
      }, debounceMsRef.current);
    });
  });

  // Cleanup on unmount. Refs go out of scope with the hook, no need to clear them.
  useEffect(() => {
    const timerRef = debounceTimerRef;
    return () => {
      observer?.disconnect();
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [observer]);

  // Heartbeat: re-emit visible set periodically so callers can refresh stats. Nobody is
  // looking at a background tab, so it stays quiet there.
  useEffect(() => {
    if (heartbeatMs <= 0) return;
    const id = setInterval(() => {
      if (visibleRef.current.size > 0 && !document.hidden) {
        handlerRef.current(Array.from(visibleRef.current));
      }
    }, heartbeatMs);
    return () => clearInterval(id);
  }, [heartbeatMs]);

  /** Stop tracking a card. */
  const forget = useCallback(
    (path: string) => {
      const el = elsRef.current.get(path);
      if (el) observer?.unobserve(el);
      elsRef.current.delete(path);
      visibleRef.current.delete(path);
    },
    [observer],
  );

  /** Returns a callback ref for a given session path. */
  const register = useCallback(
    (path: string) => {
      return (el: HTMLElement | null) => {
        if (!observer) return;
        if (!el) {
          detachedRef.current.add(path);
          // React re-attaches within the same synchronous commit, so by the time this
          // runs a path still in the set belongs to a card that really went away.
          queueMicrotask(() => {
            if (detachedRef.current.delete(path)) forget(path);
          });
          return;
        }
        detachedRef.current.delete(path);
        if (elsRef.current.get(path) === el) return;
        forget(path);
        el.dataset.path = path;
        observer.observe(el);
        elsRef.current.set(path, el);
      };
    },
    [observer, forget],
  );

  return register;
}
