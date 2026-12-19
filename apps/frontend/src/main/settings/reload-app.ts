/**
 * Reload the interface. A chunk that failed to load is often one an update
 * removed; only a reload picks up the new asset names.
 */
export function reloadApp(): void {
	window.location.reload();
}
