import type { ServerEvent } from "../shared/api.ts";

/**
 * In-process notifications: "this card changed", "the review list changed", "a job is waiting".
 * The web client hears them over one server-sent event stream and refetches what it shows; the
 * job worker hears them to start work without waiting for its next poll. Nothing is persisted
 * here, so a missed event costs a refresh, never data.
 */
export interface EventBus {
	publish(event: ServerEvent): void;
	/** Returns the function that removes the listener. */
	subscribe(listener: (event: ServerEvent) => void): () => void;
}

export function createEventBus(): EventBus {
	const listeners = new Set<(event: ServerEvent) => void>();
	return {
		publish(event) {
			for (const listener of [...listeners]) {
				try {
					listener(event);
				} catch {
					// One broken listener (a closed browser tab, say) must not silence the others.
				}
			}
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}
