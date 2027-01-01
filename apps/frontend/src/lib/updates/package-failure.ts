import { m } from "@ceraui/i18n/svelte";

// update_state.failed.reason can contain apt stderr. Only exact tokens are safe.
export function packageFailureMessage(reason: string): string | undefined {
	switch (reason) {
		case "unsupported_package_architecture":
			return m["settings.updates.unsupportedPackageArchitecture"]();
		case "unsupported_package_plan":
			return m["settings.updates.unsupportedPackagePlan"]();
		case "package_plan_save_failed":
			return m["settings.updates.packagePlanSaveFailed"]();
		case "first_party_held_back":
			return m["settings.updates.packageHeld"]();
		case "removals_required":
			return m["settings.updates.removalRequired"]();
		case "updates_disabled":
			return m["general.updateReasonDisabled"]();
		case "streaming":
			return m["general.updateReasonStreamingUnconfirmed"]();
		case "already_updating":
			return m["general.updateReasonAlreadyUpdating"]();
		case "check_unavailable":
			return m["general.updateReasonCheckUnavailable"]();
		case "refresh_failed":
			return m["general.updateCheckReasonRefreshFailed"]();
		case "discovery_failed":
			return m["general.updateCheckReasonDiscoveryFailed"]();
		case "repos_unreachable":
			return m["settings.updates.checkFailed.repos_unreachable"]();
		case "captive_portal":
			return m["settings.updates.checkFailed.captive_portal"]();
		default:
			return undefined;
	}
}
