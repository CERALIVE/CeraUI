<script lang="ts">
import { m, resolveMessageKey } from '@ceraui/i18n/svelte';
import { onDestroy } from 'svelte';
import { MediaQuery } from 'svelte/reactivity';
import { toast } from 'svelte-sonner';

import { Toaster } from '$lib/components/ui/sonner';
import { notificationLogKey } from '$lib/device-logs/log-pointer-keys';
import { viewLogsToast } from '$lib/device-logs/view-logs';
import { viewLogsMessage, viewLogsSecondary } from '$lib/device-logs/view-logs-secondary';
import { stopStreaming as stopStreamingFn } from '$lib/helpers/SystemHelper';
import { DESKTOP_CHROME_QUERY } from '$lib/layout';
import { requestDialog } from '$lib/stores/dialog-request.svelte';
import {
	type ActiveNotification,
	activeNotificationId,
	clearNotifications,
	dismiss,
	getActive,
} from '$lib/stores/notifications.svelte';
import {
	claimStartFailurePresentation,
	startFailureNoticePending,
} from '$lib/streaming/start-failure-presentation.svelte';
import { failureInteractions, registerFailures } from '../live/start-failure-toast';

const failures = registerFailures();
const interactions = failureInteractions();

// Resolve the action label i18n key against the live message registry, falling
// back to the raw key so an unknown label never blocks the deep-link affordance.
const resolveActionLabel = resolveMessageKey;

// A legacy replacement can share the original's millisecond. Keep the actual
// record, not just the timestamp, so old dismissal callbacks lose authority.
// biome-ignore lint/nursery/useSvelteReactiveClasses: The effect reads and writes this deduplication ledger; making it reactive would subscribe the effect to its own bookkeeping instead of only getActive().
const rendered = new Map<string, ActiveNotification>();

// This host used to ALSO push its own `connection-lost` toast off
// `deriveConnectionSurfaceUx`. It is gone: that field was byte-identically the
// same boolean as `showOfflineBanner`, and `PWAStatus` (which renders that
// banner) is mounted unconditionally by `Layout.svelte` — so the toast never
// said anything the banner was not already saying, at the same instant, one
// layer higher. A connection loss is an ONGOING STATE, which is a band's job;
// a toast is for a transition the operator would otherwise miss. Do NOT
// reintroduce one here.

// A toast is TRANSIENT by definition, so a persistent notification does not
// belong on this layer: given `Number.POSITIVE_INFINITY` it parked a card at
// z-index 999999999 forever, over the fixed mobile dock and over every dialog's
// primary action (task 41's fleet drill, 375/768/1024). Those notices render in
// flow instead — `main/notifications/PersistentNotices.svelte` — and keep their
// archive in the bell panel. Do NOT route them back through sonner.
$effect(() => {
	const active = getActive().filter((notification) => !notification.isPersistent);
	const activeNames = new Set<string>();

	for (const notification of active) {
		const id = activeNotificationId(notification);
		activeNames.add(id);
		const attemptId = notification.params?.attemptId;
		const failure = notification.name === 'stream_start_failed';
		const prior = rendered.get(id);
		if (prior === notification || (!failure && prior?.receivedAt === notification.receivedAt)) continue;
		if (failure && typeof attemptId === 'string') {
			// Re-delivery of the active attempt is not a competing local claim.
			if (prior) continue;
			if (startFailureNoticePending()) continue;
			if (!claimStartFailurePresentation(attemptId)) {
				dismiss(id);
				continue;
			}
		}
		rendered.set(id, notification);

		const action = notification.action;
		const close = () => {
			if (rendered.get(id) !== notification) return;
			if (failure && typeof attemptId !== 'string' && !getActive().includes(notification)) return;
			rendered.delete(id);
			dismiss(id);
		};
		const message = viewLogsMessage(notification);
		const options = {
			id,
			duration: notification.durationMs,
			dismissible: notification.isDismissable,
			...(action?.kind === 'navigate'
				? {
						...viewLogsSecondary(notification, () => {
							if (rendered.get(id) !== notification) return;
							if (failure) {
								failures.remove(id);
								close();
							} else toast.dismiss(id);
						}),
						action: {
							label: resolveActionLabel(action.labelKey),
							onClick: () => {
								requestDialog(action.target);
								if (!failure) toast.dismiss(id);
							},
						},
					}
				: viewLogsToast(notificationLogKey(notification), notification.receivedAt)),
		};
		if (failure) failures.show({ type: notification.type, message, options, settle: close });
		else toast[notification.type](message, { ...options, onDismiss: close, onAutoClose: close });
	}

	// Reap toasts whose notifications have left the active list.
	for (const [name, notice] of rendered) {
		if (!activeNames.has(name)) {
			if (notice.name === 'stream_start_failed') failures.remove(name);
			else toast.dismiss(name);
			rendered.delete(name);
		}
	}
});

// Preserve the notification reset on the existing Stop path.
const stopStreaming = (prepareDispatch?: () => boolean) => {
	failures.clear();
	toast.dismiss();
	clearNotifications();
	rendered.clear();
	void stopStreamingFn(prepareDispatch);
};

window.stopStreamingWithNotificationClear = stopStreaming;
onDestroy(() => {
	if (window.stopStreamingWithNotificationClear === stopStreaming)
		delete window.stopStreamingWithNotificationClear;
});

// The mobile layout parks a FIXED dock on the bottom edge and the toast stack
// is anchored to that same edge, so without a clearance the card lands on the
// nav and wins its hit test — board-measured at BOTH 375x812 and 768x900, and
// the second is why this is keyed on MainView's own dock query rather than on
// sonner's 600px breakpoint, which does not fire at 768. The Live screen's fixed
// Live bar sits on that same edge (above the dock on mobile) and publishes its
// height while mounted. The open checklist publishes its own height because
// the absolute panel is outside the box measured by the bar.
const isDesktop = new MediaQuery(DESKTOP_CHROME_QUERY);
const toasterOffset = $derived(
	isDesktop.current
		? { bottom: 'calc(var(--live-bar-height, 0px) + var(--live-checklist-height, 0px) + 1.5rem)' }
		: {
				bottom:
					'calc(var(--mobile-dock-height) + var(--live-bar-height, 0px) + var(--live-checklist-height, 0px) + env(safe-area-inset-bottom, 0px) + var(--toast-clearance, 1rem))',
			},
);
</script>

<Toaster
	{...interactions}
	containerAriaLabel={m["notifications.panel.title"]()}
	position="bottom-right"
	offset={toasterOffset}
	mobileOffset={toasterOffset}
/>
