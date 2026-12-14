export type TimingSafeEqual = (left: Uint8Array, right: Uint8Array) => boolean;

const utf8Encoder = new TextEncoder();

export function constantTimeEqual(supplied: string, expected: string, compareBytes?: TimingSafeEqual): boolean {
  const left = utf8Encoder.encode(supplied);
  const right = utf8Encoder.encode(expected);
  if (compareBytes) {
    return left.length === right.length && compareBytes(left, right);
  }
  const length = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let i = 0; i < length; i++) {
    difference |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return difference === 0;
}
