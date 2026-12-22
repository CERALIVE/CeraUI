// The private child channel proves listener ownership without a product endpoint.
if (!process.send) throw new Error('worker backend requires an IPC parent');
process.once('disconnect', () => process.kill(process.pid, 'SIGTERM'));

const { resolve } = await import('node:path');
const launchBoundary = process.argv.includes('--launch-boundary');
if (launchBoundary) {
	// loadConfig overlays these defaults *after* reading the private seed.
	// Leave this disposable child unpaired before either remote client boots.
	const { MOCK_CONFIG_PAIRING_DEFAULTS } = await import('../../../../backend/src/mocks/mock-config.js');
	Object.assign(MOCK_CONFIG_PAIRING_DEFAULTS, { remote_key: undefined });
}
const { setOrchestratorStateFilePathForTest } = await import(
	'../../../../backend/src/modules/system/update-orchestrator/persistence.js'
);
const { defaultOrchestratorRuntimeDeps, startUpdateOrchestrator } = await import(
	'../../../../backend/src/modules/system/update-orchestrator/runtime.js'
);
const { acquireTestOsStageControl } = await import(
	'../../../../backend/src/tests/helpers/os-stage-test-control.js'
);

if (launchBoundary) {
	const { setDnsResolverFactoryForTest } = await import('../../../../backend/src/modules/network/dns.js');
	const { setSshStatusDepsForTest } = await import('../../../../backend/src/modules/system/ssh.js');
	const { setAdapterProcDirForTest } = await import(
		'../../../../backend/src/modules/streaming/adapter-leases.js'
	);
	const { setUpdateCapabilityPathForTest } = await import(
		'../../../../backend/src/modules/system/update-capabilities.js'
	);
	const { setUpdateSettingsFilePathForTest } = await import(
		'../../../../backend/src/modules/system/update-settings.js'
	);
	// Uplink monitoring can request DNS even on a mock network. The launch
	// uses an IP literal, so no worker ever needs a real resolver or address.
	setDnsResolverFactoryForTest(() => ({
		resolve4: (_, done) => done(null, []),
		resolve6: (_, done) => done(null, []),
		cancel: () => undefined,
	}));
	setSshStatusDepsForTest({
		systemctlIsActive: async () => ({ stdout: 'inactive', stderr: '' }),
		systemctlIsEnabled: async () => ({ stdout: 'disabled', stderr: '' }),
		readShadow: () => '',
	});
	setUpdateCapabilityPathForTest(resolve('capabilities.json'));
	setUpdateSettingsFilePathForTest(resolve('update-settings.json'));
	setAdapterProcDirForTest(resolve('synthetic-adapters'));
}

// This child owns no installed OS updater. Supply its explicit test ports before
// boot, so production startup admission cannot borrow host /run or /data authority.
setOrchestratorStateFilePathForTest(resolve('update-agent.json'));
await startUpdateOrchestrator({
	...defaultOrchestratorRuntimeDeps,
	...(launchBoundary && { observeCredentials: async () => undefined }),
	acquireOsStageControl: acquireTestOsStageControl,
});

await import('../../../../backend/src/main.js');
if (launchBoundary) {
	const { installLaunchBoundary } = await import('./launch-boundary.js');
	installLaunchBoundary();
}
const { getMockState } = await import('../../../../backend/src/mocks/mock-service.js');
// Read-only: what the mock engine runs, for tests comparing it with what is saved.
process.on('message', (message: unknown) => {
	if (
		typeof message !== 'object' || message === null ||
		!('type' in message) || message.type !== 'mock-engine' || !('id' in message)
	)
		return;
	const state = getMockState();
	process.send?.({
		type: 'mock-engine',
		id: message.id,
		streaming: state.streaming.isActive,
		composition: state.engineStart?.composition ?? null,
		audioInputs: state.engineStart?.audio?.inputs ?? [],
		lastStartParams: state.lastStartParams,
		lastPreviewStart: state.lastPreviewStart,
	});
});
const { getServer } = await import('../../../../backend/src/rpc/server.js');
const { getMockPreviewServer } = await import('../../../../backend/src/mocks/providers/preview.js');
const server = getServer();
const preview = getMockPreviewServer();
if (!server || !preview) throw new Error('worker backend did not bind both listeners');

process.send({
	type: 'backend-ready',
	port: server.port,
	previewPort: preview.port,
});

export {};
