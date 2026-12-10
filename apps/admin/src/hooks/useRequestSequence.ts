import { createRequestSequence, type RequestSequence } from "@admin/utils/request-sequence";
import { useEffect, useState } from "react";

export function useRequestSequence(): RequestSequence {
  const [sequence] = useState(createRequestSequence);
  useEffect(() => sequence.invalidate, [sequence]);
  return sequence;
}
