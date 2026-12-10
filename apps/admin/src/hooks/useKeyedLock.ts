import { useCallback, useRef, useState } from "react";

export type KeyedLock<Key> = {
  tryAcquire(key: Key): (() => void) | undefined;
  isLocked(key: Key): boolean;
};

export function useKeyedLock<Key>(): KeyedLock<Key> {
  const [locked, setLocked] = useState<ReadonlySet<Key>>(() => new Set());
  const current = useRef(locked);

  const tryAcquire = useCallback((key: Key) => {
    if (current.current.has(key)) return;
    current.current = new Set(current.current).add(key);
    setLocked(current.current);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = new Set(current.current);
      next.delete(key);
      current.current = next;
      setLocked(next);
    };
  }, []);

  return { tryAcquire, isLocked: (key) => locked.has(key) };
}
