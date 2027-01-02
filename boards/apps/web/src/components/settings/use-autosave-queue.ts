import { useCallback, useRef } from "react";

type AutosaveQueueOptions<T> = {
  isEqual: (left: T, right: T) => boolean;
  send: (value: T, previous: T | null) => Promise<void>;
  onError?: (error: unknown) => void;
};

export function useAutosaveQueue<T>({
  isEqual,
  send,
  onError,
}: AutosaveQueueOptions<T>) {
  const isSavingRef = useRef(false);
  const inFlightRef = useRef<T | null>(null);
  const queuedRef = useRef<T | null>(null);
  const lastSavedRef = useRef<T | null>(null);
  const drainPromiseRef = useRef<Promise<boolean> | null>(null);

  const markSaved = useCallback((value: T) => {
    lastSavedRef.current = value;
  }, []);

  const isEqualRef = useRef(isEqual);
  isEqualRef.current = isEqual;
  const sendRef = useRef(send);
  sendRef.current = send;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const needsSave = useCallback((value: T) => {
    const equal = isEqualRef.current;

    if (isSavingRef.current) {
      if (inFlightRef.current !== null && equal(inFlightRef.current, value)) {
        queuedRef.current = null;
        return false;
      }
      return true;
    }

    if (lastSavedRef.current !== null && equal(lastSavedRef.current, value)) {
      queuedRef.current = null;
      return false;
    }

    return true;
  }, []);

  const drain = useCallback(async (initial: T): Promise<boolean> => {
    const equal = isEqualRef.current;
    let current: T | null = initial;
    let succeeded = false;

    try {
      while (current !== null) {
        const payload = current;
        inFlightRef.current = payload;

        try {
          await sendRef.current(payload, lastSavedRef.current);
          lastSavedRef.current = payload;
          succeeded = true;
        } catch (error) {
          onErrorRef.current?.(error);
          succeeded = false;
        }

        const queued = queuedRef.current;
        queuedRef.current = null;

        if (
          queued !== null &&
          (lastSavedRef.current === null ||
            !equal(lastSavedRef.current, queued))
        ) {
          current = queued;
        } else {
          current = null;
        }
      }
    } finally {
      isSavingRef.current = false;
      inFlightRef.current = null;
    }

    return succeeded;
  }, []);

  const save = useCallback(
    (value: T): Promise<boolean> => {
      if (isSavingRef.current) {
        queuedRef.current =
          inFlightRef.current !== null &&
          isEqualRef.current(inFlightRef.current, value)
            ? null
            : value;
        return drainPromiseRef.current ?? Promise.resolve(false);
      }

      if (
        lastSavedRef.current !== null &&
        isEqualRef.current(lastSavedRef.current, value)
      ) {
        queuedRef.current = null;
        return Promise.resolve(true);
      }

      isSavingRef.current = true;
      const pending = drain(value);
      drainPromiseRef.current = pending;
      void pending.finally(() => {
        if (drainPromiseRef.current === pending) {
          drainPromiseRef.current = null;
        }
      });

      return pending;
    },
    [drain],
  );

  return { needsSave, save, markSaved };
}
