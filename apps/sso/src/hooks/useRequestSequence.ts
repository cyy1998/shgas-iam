import { useEffect, useState } from "react";

export function useRequestSequence() {
  const [sequence] = useState(() => {
    let version = 0;
    return {
      start() {
        const started = ++version;
        return { isCurrent: () => started === version };
      },
      invalidate() {
        version += 1;
      },
    };
  });
  useEffect(() => sequence.invalidate, [sequence]);
  return sequence;
}
