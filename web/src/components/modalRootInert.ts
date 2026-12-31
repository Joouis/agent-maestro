type InertElement = HTMLElement & { inert?: boolean };

const lockCounts = new WeakMap<HTMLElement, number>();
const baselineInert = new WeakMap<HTMLElement, boolean>();

/**
 * Reference-counted inert lock for `#root` across portal modals so overlapping
 * opens or modal-to-modal handoffs never leave the app root stuck inert.
 */
export function acquireAppRootInert(): () => void {
  const appRoot = document.getElementById("root") as InertElement | null;
  if (!appRoot) {
    return () => {};
  }

  const prevCount = lockCounts.get(appRoot) ?? 0;
  if (prevCount === 0) {
    baselineInert.set(appRoot, Boolean(appRoot.inert));
  }
  lockCounts.set(appRoot, prevCount + 1);
  appRoot.inert = true;

  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const count = lockCounts.get(appRoot) ?? 0;
    if (count <= 1) {
      lockCounts.delete(appRoot);
      const restore = baselineInert.get(appRoot) ?? false;
      baselineInert.delete(appRoot);
      appRoot.inert = restore;
    } else {
      lockCounts.set(appRoot, count - 1);
    }
  };
}
