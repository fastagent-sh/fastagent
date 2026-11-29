/**
 * Per-instance work tracker counting unsettled message turns and active remote auth flows.
 * Each opened agent instance owns its own tracker so concurrent instances in one process never
 * report another instance's work as busy.
 */
export interface WorkTracker {
  begin(): () => void;
  active(): number;
  onIdle?(listener: () => void): () => void;
  waitForIdle?(timeoutMs: number): Promise<boolean>;
}

/** Create an isolated work tracker for one agent instance. */
export function createWorkTracker(): Required<WorkTracker> {
  let inFlight = 0;
  const idleListeners = new Set<() => void>();

  const notifyIdle = (): void => {
    for (const listener of [...idleListeners]) {
      try {
        listener();
      } catch {
        // Idle observers manage their own error handling.
      }
    }
  };

  return {
    begin() {
      inFlight += 1;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        inFlight -= 1;
        if (inFlight === 0) notifyIdle();
      };
    },
    active: () => inFlight,
    onIdle(listener) {
      idleListeners.add(listener);
      return () => {
        idleListeners.delete(listener);
      };
    },
    waitForIdle(timeoutMs) {
      if (inFlight === 0 || timeoutMs <= 0) return Promise.resolve(inFlight === 0);
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          unsub();
          resolve(inFlight === 0);
        }, timeoutMs);
        timer.unref?.();
        const unsub = () => {
          clearTimeout(timer);
          idleListeners.delete(onZero);
        };
        const onZero = () => {
          if (inFlight !== 0) return;
          unsub();
          resolve(true);
        };
        idleListeners.add(onZero);
      });
    },
  };
}
