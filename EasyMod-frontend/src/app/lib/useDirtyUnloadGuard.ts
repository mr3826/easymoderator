import { useEffect } from "react";

/**
 * useDirtyUnloadGuard — the house dirty-navigation pattern (PoliciesTab /
 * DeliverySettings / AddProduct precedent): while unsaved edits are live, a
 * tab close/reload must warn via `beforeunload`. Deliberately NOT a
 * react-router blocker — every existing surface uses beforeunload, and this
 * hook only removes that duplication. Callers gate their own edit rights
 * (owners cannot be dirtied without permission anyway; non-owners never pass
 * a dirty flag because the write controls are read-only).
 */
export function useDirtyUnloadGuard(dirty: boolean): void {
  useEffect(() => {
    if (!dirty) return undefined;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);
}
