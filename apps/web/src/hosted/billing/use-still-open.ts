"use client";

import { useCallback, useEffect, useRef } from "react";

/**
 * Whether the surface that started an async action is still there. An action that waits before it
 * pays asks this right before it sends: an owner who has left has not agreed to pay any more.
 */
export function useStillOpen(open = true) {
	const openRef = useRef(open);
	useEffect(() => {
		openRef.current = open;
		return () => {
			openRef.current = false;
		};
	}, [open]);
	return useCallback(() => openRef.current, []);
}
