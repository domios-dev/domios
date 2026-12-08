import { useLayoutEffect } from "react";
import { invalidateNativeSurfaces } from "./nativeSurfaceCoordinator";

/**
 * For an in-tree `data-host-layer` element that mounts, unmounts or changes size: native app
 * webviews re-check whether it overlaps them, so it is never painted underneath one.
 */
export function useHostLayerPresence(signature: unknown): void {
  useLayoutEffect(() => {
    invalidateNativeSurfaces();
    return invalidateNativeSurfaces;
  }, [signature]);
}
