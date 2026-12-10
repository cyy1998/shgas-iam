import { useCallback, useRef, useState } from "react";

export type SingleFlight = {
  active: boolean;
  tryAcquire(): (() => void) | undefined;
};

export function useSingleFlight(): SingleFlight {
  const [active, setActive] = useState(false);
  const current = useRef<() => void>(undefined);

  const tryAcquire = useCallback(() => {
    if (current.current) return;

    const release = () => {
      if (current.current !== release) return;
      current.current = undefined;
      setActive(false);
    };
    current.current = release;
    setActive(true);
    return release;
  }, []);

  return { active, tryAcquire };
}
