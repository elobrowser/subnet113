/**
 * Follow a main-frame navigation triggered by an input. An acknowledged mouse
 * release can precede both the start of a form post and the new document.
 * Give a fast response a chance to land before the next operation, without
 * making a click wait indefinitely on a download or a slow server.
 */
export function watchActionNavigation(
  targetId: string,
  subscribe: (targetId: string, handler: (event: any) => void) => () => void,
  patienceMs = 500,
) {
  let requested = false;
  let committed = false;
  let loaded = false;
  let wake: (() => void) | undefined;
  let onCommit: (() => void) | undefined;
  const dispose = subscribe(targetId, ({ method, params }) => {
    if (
      (method === "Page.frameRequestedNavigation" ||
        method === "Page.frameStartedNavigating") &&
      params?.frameId === targetId &&
      (!params.disposition || params.disposition === "currentTab")
    ) {
      requested = true;
      committed = loaded = false;
    } else if (
      method === "Page.frameNavigated" &&
      params?.frame?.id === targetId &&
      !params.frame.parentId
    ) {
      committed = true;
      loaded = false;
      const notify = onCommit;
      onCommit = undefined;
      notify?.();
    } else if (method === "Page.loadEventFired" && committed) {
      loaded = true;
      wake?.();
    } else if (
      (method === "Page.navigatedWithinDocument" ||
        method === "Page.frameStoppedLoading") &&
      params?.frameId === targetId
    ) {
      requested = false;
      wake?.();
    }
  });

  return {
    dispose,
    // If the original document has gone away so has its file-input probe.
    replaced: () => committed,
    // The renderer reported that the input started a navigation. Its
    // request event may still be on the way: wait as if it had arrived.
    expect() {
      requested = true;
    },
    async settle(
      afterCommit?: () => void,
      releaseIfIdle?: () => Promise<void> | undefined,
    ) {
      // The reply to a synchronous HTML activation can arrive just before
      // its form submission starts. Keep observing during the already
      // required chooser cleanup. Its reply is a fence, not a sleep.
      if (!requested && !committed && releaseIfIdle) {
        await releaseIfIdle();
        afterCommit = undefined;
      }
      if (!requested || loaded) return;
      if (committed) afterCommit?.();
      else onCommit = afterCommit;
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          wake = undefined;
          onCommit = undefined;
          resolve();
        };
        const timer = setTimeout(finish, patienceMs);
        wake = finish;
      });
    },
  };
}
