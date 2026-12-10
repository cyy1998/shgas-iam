export type RequestToken = {
  isCurrent(): boolean;
};

export type RequestSequence = {
  start(): RequestToken;
  invalidate(): void;
};

export function createRequestSequence(): RequestSequence {
  let current: RequestToken | undefined;

  return {
    start() {
      const token: RequestToken = { isCurrent: () => token === current };
      current = token;
      return token;
    },
    invalidate() {
      current = undefined;
    },
  };
}
