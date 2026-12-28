// Failed imports are cached by document URL. A fragment gives the browser
// a fresh module identity without changing the HTTP or Workbox cache key.
export function lazyModule<T>(url: string, first?: () => Promise<T>) {
	let attempt = 0;
	return async (): Promise<T> => {
		const current = attempt;
		try {
			if (current === 0 && first) return await first();
			const src = current === 0 ? url : `${url}#${current}`;
			return await import(/* @vite-ignore */ src);
		} catch (error) {
			// Vite removes a failed stylesheet on the next preload. Only a
			// rejected JS import (TypeError) needs a different module URL.
			if (error instanceof TypeError) attempt = current + 1;
			throw error;
		}
	};
}
