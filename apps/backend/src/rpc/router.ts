/**
 * RPC Router - Main router combining all procedures
 */

import { os } from "@orpc/server";

import {
	configureAddonProcedure,
	getAddonStatusProcedure,
	installAddonProcedure,
	listAddonsProcedure,
	uninstallAddonProcedure,
} from "./procedures/addons.procedure.ts";
import { setAudioMixProcedure } from "./procedures/audio-mix.procedure.ts";
import {
	loginProcedure,
	logoutProcedure,
	revokeTokenProcedure,
	setPasswordProcedure,
} from "./procedures/auth.procedure.ts";
import {
	bluetoothConnectProcedure,
	bluetoothDisableProcedure,
	bluetoothDisconnectProcedure,
	bluetoothEnableProcedure,
	bluetoothForgetProcedure,
	bluetoothPairProcedure,
	bluetoothScanStartProcedure,
	bluetoothScanStopProcedure,
	bluetoothTrustProcedure,
	getBluetoothStatusProcedure,
} from "./procedures/bluetooth.procedure.ts";
import {
	devEmitProcedure,
	devRebindWifiProcedure,
} from "./procedures/dev.procedure.ts";
import {
	clearEventsProcedure,
	eventBootsProcedure,
	listEventsProcedure,
} from "./procedures/events.procedure.ts";
import {
	aroundLogsProcedure,
	clearAllLogsProcedure,
	createLogBundleProcedure,
	createLogExportProcedure,
	deleteLegacyDebugProcedure,
	followStartProcedure,
	followStopProcedure,
	getLogStorageProcedure,
	logBootsProcedure,
	previewLogBundleProcedure,
	queryLogsProcedure,
	setLogRetentionProcedure,
} from "./procedures/logs.procedure.ts";
import {
	acknowledgeMutationProcedure,
	configureModemProcedure,
	decommissionMutationProcedure,
	getAllModemsProcedure,
	getApnHelpProcedure,
	getFccUnlockProcedure,
	getModemBandsProcedure,
	getModemCapabilitiesProcedure,
	getModemGpsProcedure,
	getModemSmsProcedure,
	getModemUssdProcedure,
	getRadioHealthProcedure,
	getUsbModeOptionsProcedure,
	listMutationBlocksProcedure,
	rebaselineMutationProcedure,
	scanModemProcedure,
	setFccUnlockProcedure,
	setFiveGPreferenceProcedure,
	setModemBandsProcedure,
	setModemCapabilitiesProcedure,
	setModemGpsProcedure,
	setUsbModeProcedure,
	unlockSimPin2Procedure,
	unlockSimProcedure,
	unlockSimPukProcedure,
	ussdCancelProcedure,
	ussdInitiateProcedure,
	ussdRespondProcedure,
} from "./procedures/modems.procedure.ts";
import {
	clearModemCredentialsProcedure,
	setModemCredentialsProcedure,
	verifyModemCredentialsProcedure,
} from "./procedures/modems-credentials.procedure.ts";
import {
	openRouterAdminProcedure,
	setRouterControlProcedure,
	setRouterNetModeProcedure,
	setRouterSubnetProcedure,
} from "./procedures/modems-router.procedure.ts";
import {
	configureNetworkInterfaceProcedure,
	getNetworkInterfacesProcedure,
	setEthernetRoleProcedure,
	setNetworkIngestEnabledProcedure,
} from "./procedures/network.procedure.ts";
import {
	dismissNotificationProcedure,
	getPersistentNotificationsProcedure,
} from "./procedures/notifications.procedure.ts";
import {
	completePairingProcedure,
	generateClaimCodeProcedure,
} from "./procedures/pairing.procedure.ts";
import { relayValidateProcedure } from "./procedures/relay.procedure.ts";
import {
	getRelaysProcedure,
	getStatusProcedure,
} from "./procedures/status.procedure.ts";
import {
	getAudioCodecsProcedure,
	getConfigProcedure,
	getEngineProcedure,
	getMockHardwareProcedure,
	getPipelinesProcedure,
	listDevicesProcedure,
	reloadAudioDelayProcedure,
	setBitrateProcedure,
	setConfigProcedure,
	setMockDeviceAttachedProcedure,
	setMockHardwareProcedure,
	setSourceVisibilityProcedure,
	streamHealthProcedure,
	streamingStartProcedure,
	streamingStopProcedure,
	switchAudioProcedure,
	switchInputProcedure,
} from "./procedures/streaming.procedure.ts";
import {
	allowCellularOnceProcedure,
	checkForUpdatesProcedure,
	checkUpdatesNowProcedure,
	getCloudProvidersProcedure,
	getLogProcedure,
	getRevisionsProcedure,
	getSensorsProcedure,
	getSyslogProcedure,
	getUpdateCapabilitiesProcedure,
	getUpdateDetailsProcedure,
	getUpdateSettingsProcedure,
	installUpdatesNowProcedure,
	kioskConfigureProcedure,
	kioskOskProcedure,
	kioskStartProcedure,
	kioskStatusProcedure,
	kioskStopProcedure,
	mintPreviewTokenProcedure,
	poweroffProcedure,
	rebootProcedure,
	setAutostartAfterUpdateProcedure,
	setAutostartProcedure,
	setRemoteConfigProcedure,
	setUpdateSettingsProcedure,
	sshResetPasswordProcedure,
	sshSetPersistentProcedure,
	sshStartProcedure,
	sshStopProcedure,
	startUpdateProcedure,
	updateOutcomeProcedure,
} from "./procedures/system.procedure.ts";
import { heartbeatProcedure } from "./procedures/ui.procedure.ts";
import {
	getWifiAdapterModesProcedure,
	getWifiStatusProcedure,
	hotspotConfigureProcedure,
	hotspotPrepareProcedure,
	hotspotStartProcedure,
	hotspotStopProcedure,
	setWifiAdapterModeProcedure,
	setWifiCountryProcedure,
	wifiConnectNewProcedure,
	wifiConnectProcedure,
	wifiDisconnectProcedure,
	wifiForgetProcedure,
	wifiScanProcedure,
} from "./procedures/wifi.procedure.ts";
import type { RPCContext } from "./types.ts";

// Context-typed builder: every procedure is built with `os.$context<RPCContext>()`,
// so the routers that group them must carry the same initial context. A bare
// `os.router()` (initial context `Record<never, never>`) rejects every RPCContext
// procedure as not assignable to `Lazyable<Procedure<Record<never, never>, …>>`.
const base = os.$context<RPCContext>();

const stableRoutes = {
	ui: base.router({ heartbeat: heartbeatProcedure }),
	logs: base.router({
		query: queryLogsProcedure,
		around: aroundLogsProcedure,
		boots: logBootsProcedure,
		followStart: followStartProcedure,
		followStop: followStopProcedure,
		getStorage: getLogStorageProcedure,
		setRetention: setLogRetentionProcedure,
		deleteLegacyDebug: deleteLegacyDebugProcedure,
		clearAll: clearAllLogsProcedure,
		createExport: createLogExportProcedure,
		previewBundle: previewLogBundleProcedure,
		createBundle: createLogBundleProcedure,
	}),
	events: base.router({
		list: listEventsProcedure,
		boots: eventBootsProcedure,
		clear: clearEventsProcedure,
	}),
	auth: base.router({
		login: loginProcedure,
		setPassword: setPasswordProcedure,
		logout: logoutProcedure,
		revokeToken: revokeTokenProcedure,
	}),

	streaming: base.router({
		start: streamingStartProcedure,
		stop: streamingStopProcedure,
		setBitrate: setBitrateProcedure,
		getPipelines: getPipelinesProcedure,
		getAudioCodecs: getAudioCodecsProcedure,
		getConfig: getConfigProcedure,
		setConfig: setConfigProcedure,
		setSourceVisibility: setSourceVisibilityProcedure,
		streamHealth: streamHealthProcedure,
		getEngine: getEngineProcedure,
		listDevices: listDevicesProcedure,
		switchInput: switchInputProcedure,
		switchAudio: switchAudioProcedure,
		setAudioMix: setAudioMixProcedure,
		reloadAudioDelay: reloadAudioDelayProcedure,
		// Dev-only mock hardware switcher
		setMockHardware: setMockHardwareProcedure,
		getMockHardware: getMockHardwareProcedure,
		// Dev-only single-device unplug/replug seam (C7)
		setMockDeviceAttached: setMockDeviceAttachedProcedure,
	}),

	modems: base.router({
		getAll: getAllModemsProcedure,
		getApnHelp: getApnHelpProcedure,
		getRadioHealth: getRadioHealthProcedure,
		configure: configureModemProcedure,
		scan: scanModemProcedure,
		unlockSim: unlockSimProcedure,
		unlockSimPin2: unlockSimPin2Procedure,
		unlockSimPuk: unlockSimPukProcedure,
		setUsbMode: setUsbModeProcedure,
		getUsbModeOptions: getUsbModeOptionsProcedure,
		getFccUnlock: getFccUnlockProcedure,
		setFccUnlock: setFccUnlockProcedure,
		getBands: getModemBandsProcedure,
		setBands: setModemBandsProcedure,
		getCapabilities: getModemCapabilitiesProcedure,
		setCapabilities: setModemCapabilitiesProcedure,
		setCredentials: setModemCredentialsProcedure,
		clearCredentials: clearModemCredentialsProcedure,
		verifyCredentials: verifyModemCredentialsProcedure,
		setFiveGPreference: setFiveGPreferenceProcedure,
		openRouterAdmin: openRouterAdminProcedure,
		setRouterControl: setRouterControlProcedure,
		setRouterNetMode: setRouterNetModeProcedure,
		setRouterSubnet: setRouterSubnetProcedure,
		getSms: getModemSmsProcedure,
		getGps: getModemGpsProcedure,
		setGps: setModemGpsProcedure,
		getUssd: getModemUssdProcedure,
		ussdInitiate: ussdInitiateProcedure,
		ussdRespond: ussdRespondProcedure,
		ussdCancel: ussdCancelProcedure,
		listMutationBlocks: listMutationBlocksProcedure,
		acknowledgeMutation: acknowledgeMutationProcedure,
		decommissionMutation: decommissionMutationProcedure,
		rebaselineMutation: rebaselineMutationProcedure,
	}),

	wifi: base.router({
		getStatus: getWifiStatusProcedure,
		connect: wifiConnectProcedure,
		disconnect: wifiDisconnectProcedure,
		connectNew: wifiConnectNewProcedure,
		forget: wifiForgetProcedure,
		scan: wifiScanProcedure,
		hotspotStart: hotspotStartProcedure,
		hotspotStop: hotspotStopProcedure,
		hotspotPrepare: hotspotPrepareProcedure,
		hotspotConfigure: hotspotConfigureProcedure,
		setCountry: setWifiCountryProcedure,
		getAdapterModes: getWifiAdapterModesProcedure,
		setAdapterMode: setWifiAdapterModeProcedure,
	}),

	bluetooth: base.router({
		getStatus: getBluetoothStatusProcedure,
		enable: bluetoothEnableProcedure,
		disable: bluetoothDisableProcedure,
		scanStart: bluetoothScanStartProcedure,
		scanStop: bluetoothScanStopProcedure,
		pair: bluetoothPairProcedure,
		trust: bluetoothTrustProcedure,
		forget: bluetoothForgetProcedure,
		connect: bluetoothConnectProcedure,
		disconnect: bluetoothDisconnectProcedure,
	}),

	network: base.router({
		getInterfaces: getNetworkInterfacesProcedure,
		configure: configureNetworkInterfaceProcedure,
		setIngestEnabled: setNetworkIngestEnabledProcedure,
		setEthernetRole: setEthernetRoleProcedure,
	}),

	system: base.router({
		getRevisions: getRevisionsProcedure,
		getSensors: getSensorsProcedure,
		getLog: getLogProcedure,
		getSyslog: getSyslogProcedure,
		poweroff: poweroffProcedure,
		reboot: rebootProcedure,
		startUpdate: startUpdateProcedure,
		updateOutcome: updateOutcomeProcedure,
		getUpdateSettings: getUpdateSettingsProcedure,
		setUpdateSettings: setUpdateSettingsProcedure,
		getUpdateCapabilities: getUpdateCapabilitiesProcedure,
		checkForUpdates: checkForUpdatesProcedure,
		checkUpdatesNow: checkUpdatesNowProcedure,
		installUpdatesNow: installUpdatesNowProcedure,
		allowCellularOnce: allowCellularOnceProcedure,
		getUpdateDetails: getUpdateDetailsProcedure,
		sshStart: sshStartProcedure,
		sshStop: sshStopProcedure,
		sshSetPersistent: sshSetPersistentProcedure,
		sshResetPassword: sshResetPasswordProcedure,
		getCloudProviders: getCloudProvidersProcedure,
		setRemoteConfig: setRemoteConfigProcedure,
		setAutostart: setAutostartProcedure,
		setAutostartAfterUpdate: setAutostartAfterUpdateProcedure,
		kioskStatus: kioskStatusProcedure,
		kioskStart: kioskStartProcedure,
		kioskStop: kioskStopProcedure,
		kioskConfigure: kioskConfigureProcedure,
		kioskOsk: kioskOskProcedure,
		mintPreviewToken: mintPreviewTokenProcedure,
	}),

	status: base.router({
		getStatus: getStatusProcedure,
		getRelays: getRelaysProcedure,
	}),

	relay: base.router({
		validate: relayValidateProcedure,
	}),

	notifications: base.router({
		getPersistent: getPersistentNotificationsProcedure,
		dismiss: dismissNotificationProcedure,
	}),

	pairing: base.router({
		generateClaimCode: generateClaimCodeProcedure,
		completePairing: completePairingProcedure,
	}),

	addons: base.router({
		list: listAddonsProcedure,
		install: installAddonProcedure,
		uninstall: uninstallAddonProcedure,
		configure: configureAddonProcedure,
		getStatus: getAddonStatusProcedure,
	}),
};

// HARD-GATED: the `dev` namespace is registered ONLY outside production, so in a
// production build `dev.*` paths resolve to "Unknown procedure path".
export const appRouter = os.$context<RPCContext>().router(
	process.env.NODE_ENV !== "production"
		? {
				...stableRoutes,
				dev: base.router({
					emit: devEmitProcedure,
					rebindWifi: devRebindWifiProcedure,
				}),
			}
		: stableRoutes,
);

export type AppRouter = typeof appRouter;
