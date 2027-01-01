import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
	deviceKindToPipelineId,
	MEDIA_TYPE_H264,
	MEDIA_TYPE_H265,
	MEDIA_TYPE_MJPEG,
} from '@ceraui/rpc';
import {
	type ActiveEncode,
	type CaptureDevice,
	type CaptureStreamSource,
	devicesMessageSchema,
	type HardwareType,
	normalizeFramerateToRung,
	parseFramerateFraction,
	sourcesMessageSchema,
	statusResponseSchema,
	switchInputInputSchema,
	switchInputOutputSchema,
} from '@ceraui/rpc/schemas';
import { expect, type Page, type TestInfo } from '@playwright/test';

import { evidencePath, navigateTo } from './index.js';
import type { HardwareInputConfig } from './input-picker-hardware-config.js';

const OPERATOR_ACTION_TIMEOUT_MS = 120_000;
const HARDWARE_TEST_TIMEOUT_MS = 420_000;
const PASS_ARTIFACT_NAME = 'input-picker-hardware.json';

function expectedSocketOrigin(deviceUrl: string): string {
	const expected = new URL(deviceUrl);
	expected.protocol = expected.protocol === 'https:' ? 'wss:' : 'ws:';
	return expected.origin;
}

type Inputs = Pick<HardwareInputConfig, 'deviceUrl' | 'primaryInputId' | 'targetInputId'>;
const liveStatus = statusResponseSchema.pick({
	is_streaming: true,
	active_encode: true,
	stream_lifecycle: true,
});

// Require exact IDs to prove presence. Either spelling disqualifies absence.
function nodeKey(id: string) {
	return id.replace(/^\/dev\/(?=video\d+$)/, '');
}

function isUvcCodec(kind: CaptureDevice['kind']) {
	return kind === 'uvc_h264' || kind === 'uvc_h265';
}

function matchesCapturePipeline(row: CaptureStreamSource) {
	const scalar = deviceKindToPipelineId(row.kind);
	if (row.pipelineId === scalar) return true;
	if (row.pipelineId !== 'v4l_mjpeg' || row.selectedInputMode !== 'mjpeg') return false;
	if (row.kind !== 'mjpeg' && !isUvcCodec(row.kind)) return false;
	if (
		isUvcCodec(row.kind) &&
		row.inputModes?.some(
			(mode) =>
				isUvcCodec(mode.inputMode) ||
				mode.mediaType === MEDIA_TYPE_H264 ||
				mode.mediaType === MEDIA_TYPE_H265 ||
				mode.pipelineId === scalar,
		)
	)
		return false;

	// V4L publishes its selected JPEG ladder on the row too. Count conflicting claims first.
	const jpeg = row.inputModes?.filter(
		(mode) =>
			mode.inputMode === 'mjpeg' ||
			mode.mediaType === MEDIA_TYPE_MJPEG ||
			mode.pipelineId === deviceKindToPipelineId('mjpeg') ||
			mode.pipelineId === row.pipelineId,
	);
	const family = jpeg?.[0];
	return (
		jpeg?.length === 1 &&
		family?.inputMode === row.selectedInputMode &&
		family.mediaType === MEDIA_TYPE_MJPEG &&
		family.pipelineId === row.pipelineId &&
		isDeepStrictEqual(family.modes, row.modes) &&
		family.modes.every(
			({ media_type }) => media_type === undefined || media_type === MEDIA_TYPE_MJPEG,
		) &&
		family.modes.some(
			({ framerates, other_framerates }) =>
				framerates.some((fps) => fps > 0) || other_framerates?.some((fps) => fps > 0),
		)
	);
}

// Raw camera fractions can be off the preset ladder. Decimal presets must normalize.
function captureRate(rate: string) {
	if (/^\d+\.\d+$/.test(rate)) return normalizeFramerateToRung(rate);
	if (!/^\d+(?:\/\d+)?$/.test(rate)) return;
	if (rate.split('/').some((part) => Number(part) <= 0 || Number(part) > 0x7fffffff)) return;
	return normalizeFramerateToRung(rate) ?? parseFramerateFraction(rate);
}

function matchesDualCamera(device: CaptureDevice, source: CaptureStreamSource) {
	if (device.kind !== source.kind || device.device_path !== source.devicePath) return false;
	const codec = source.kind === 'uvc_h264' ? MEDIA_TYPE_H264 : MEDIA_TYPE_H265;
	const jpeg = device.modes?.filter(
		(mode) => mode.pipeline_kind === 'mjpeg' || mode.media_type === MEDIA_TYPE_MJPEG,
	);
	const family = jpeg?.[0];
	return (
		jpeg?.length === 1 &&
		family?.pipeline_kind === 'mjpeg' &&
		family.media_type === MEDIA_TYPE_MJPEG &&
		device.modes?.some(
			(mode) =>
				mode.pipeline_kind === source.kind &&
				mode.media_type === codec &&
				mode.caps.every((cap) => cap.media_type === undefined || cap.media_type === codec) &&
				mode.caps.some(
					({ width = 0, height = 0, framerate = '' }) =>
						width > 0 && height > 0 && captureRate(framerate) !== undefined,
				),
		) &&
		family.caps.every(
			(cap) => cap.media_type === undefined || cap.media_type === MEDIA_TYPE_MJPEG,
		) &&
		family.caps.some(({ width, height, framerate = '' }) => {
			const fps = captureRate(framerate);
			return (
				fps !== undefined &&
				source.modes.some(
					(mode) =>
						mode.width === width &&
						mode.height === height &&
						(mode.framerates.includes(fps) || mode.other_framerates?.includes(fps)),
				)
			);
		})
	);
}

// Only the login snapshots are unsequenced. Each subsequent topic has its
// own counter. Never let a late event repair a failed or interrupted trial.
export class InputSwitchProof {
	private hardware?: HardwareType;
	private connected = false;
	private failure?: string;
	private phase: 'initial' | 'attach' | 'click' | 'sent' | 'accepted' | 'detach' = 'initial';
	private readonly seq = new Map<string, number>();
	private readonly ids = new Set<string>();
	private request?: string;
	private duration?: number;
	private target: CaptureStreamSource | undefined;
	private videoPath: string | undefined;
	private encode: ActiveEncode | undefined;
	private deviceGone = false;
	private sourceGone?: 'lost' | 'removed';
	private readonly stableIds = new Map<string, string>();
	private readonly groups = new Map<string, string>();
	private videoDevices: readonly CaptureDevice[] = [];
	private captures: readonly CaptureStreamSource[] = [];
	private selectedPath: string | undefined;
	private primaryPath: string | undefined;
	private sourcePrimaryPath: string | undefined;

	constructor(private readonly inputs: Inputs) {}

	// The device reports a platform class, not the operator's board model.
	get deviceClass() {
		this.check();
		if (!this.hardware) throw new Error('Missing device class');
		return this.hardware;
	}

	// Either inventory can be first to report the optional physical identifiers.
	private physical(row: CaptureDevice | CaptureStreamSource) {
		if (row.kind === 'test' || row.kind === 'network' || row.kind === 'audio') return false;
		if (
			'available' in row &&
			row.available &&
			(row.lost || row.unavailableReason || !matchesCapturePipeline(row))
		)
			return false;
		const [id, stable, group] =
			'input_id' in row
				? [row.input_id, row.stable_id, row.physical_group_id]
				: [row.id, row.stableId, row.physicalGroupId];
		const { primaryInputId, targetInputId } = this.inputs;
		const other = id === primaryInputId ? targetInputId : primaryInputId;
		for (const [values, value] of [
			[this.stableIds, stable],
			[this.groups, group],
		] as const) {
			if (!value) continue;
			if (values.get(other) === value || (values.has(id) && values.get(id) !== value)) return false;
			values.set(id, value);
		}
		return true;
	}

	// Identity can first arrive on either topic after the other already reported a new node.
	private reconcileInventories() {
		const { primaryInputId: primary, targetInputId: target } = this.inputs;
		const stable = this.stableIds.get(target);
		const group = this.groups.get(target);
		if (
			this.videoDevices.some(
				(d) =>
					d.input_id !== target &&
					((stable && d.stable_id === stable) ||
						(group && !this.videoPath && d.physical_group_id === group)),
			) ||
			this.captures.some(
				(s) =>
					s.id !== target &&
					((stable && s.stableId === stable) ||
						(group && !this.target?.available && s.physicalGroupId === group)),
			)
		) {
			this.failure = 'Target alias in camera inventory';
			return;
		}
		for (const id of [primary, target]) {
			const device = this.videoDevices.find((d) => d.input_id === id);
			const source = this.captures.find((s) => s.id === id);
			if (source?.available && source.pipelineId === 'v4l_mjpeg' && isUvcCodec(source.kind)) {
				// The catalog is shared: an offered UVC codec would win, and USB competes with V4L.
				const conflicts = (pipeline: string) =>
					pipeline === deviceKindToPipelineId(source.kind) ||
					pipeline === deviceKindToPipelineId('mjpeg');
				if (
					this.captures.some(
						(peer) =>
							peer.available &&
							(conflicts(peer.pipelineId) || peer.inputModes?.some((m) => conflicts(m.pipelineId))),
					) ||
					(device && !matchesDualCamera(device, source))
				) {
					this.failure = 'Invalid dual camera inventory';
					return;
				}
			}
			// A fallback scan can group a camera as usb/other before engine metadata arrives.
			if (
				device &&
				source?.available &&
				device.kind !== 'usb' &&
				device.kind !== 'other' &&
				device.kind !== source.kind
			) {
				this.failure = 'Contradictory capture kind in camera inventory';
				return;
			}
		}
	}

	open(url: string) {
		const endpoint = new URL(url);
		if (
			endpoint.origin !== expectedSocketOrigin(this.inputs.deviceUrl) ||
			endpoint.pathname !== '/ws'
		)
			return false;
		if (this.connected || this.failure) {
			this.disconnect();
			return false;
		}
		this.connected = true;
		return true;
	}

	disconnect() {
		this.failure = 'Device RPC socket disconnected or replaced';
	}

	private check() {
		if (this.failure) throw new Error(this.failure);
		if (!this.connected) throw new Error('Missing device RPC socket');
	}

	send(frame: unknown) {
		if (!frame || typeof frame !== 'object' || !('path' in frame) || !Array.isArray(frame.path))
			return;
		const id = 'id' in frame && typeof frame.id === 'string' ? frame.id : undefined;
		if (id && this.ids.has(id)) {
			this.failure = 'Reused RPC request ID';
			return;
		}
		if (id) this.ids.add(id);
		const [group, method] = frame.path;
		if (
			group === 'dev' ||
			(group === 'streaming' &&
				(method === 'setMockDeviceAttached' || method === 'setMockHardware'))
		) {
			this.failure = 'Mock RPC invalidates physical capture evidence';
			return;
		}
		if (group !== 'streaming') return;
		if (method === 'start' || method === 'stop') this.failure = 'Stream restarted or stopped';
		if (method !== 'switchInput') return;
		const input = switchInputInputSchema.safeParse('input' in frame && frame.input);
		if (
			this.phase !== 'click' ||
			!this.attachedNow() ||
			frame.path.length !== 2 ||
			input.data?.input_id !== this.inputs.targetInputId ||
			!id?.trim()
		) {
			this.failure = 'Unexpected switch request';
			return;
		}
		this.request = id;
		this.phase = 'sent';
	}

	receive(frame: unknown) {
		if (!this.connected || this.failure || !frame || typeof frame !== 'object') return;
		const topics = ['devices', 'sources', 'status'].filter((key) => key in frame);
		if (
			topics.length > 1 ||
			(topics.length && ('id' in frame || 'result' in frame || 'error' in frame))
		) {
			this.failure = 'Ambiguous device broadcast';
			return;
		}
		if ('id' in frame && typeof frame.id === 'string') {
			this.ids.add(frame.id);
			if (frame.id !== this.request) return;
			const result = switchInputOutputSchema.safeParse('result' in frame && frame.result).data;
			if (
				this.phase !== 'sent' ||
				'error' in frame ||
				!result?.success ||
				result.error ||
				result.active_input !== this.inputs.targetInputId ||
				result.gap_ms === undefined ||
				result.gap_ms > 67
			) {
				this.failure = 'Invalid switch reply or backend command gap';
				return;
			}
			this.duration = result.gap_ms;
			this.phase = 'accepted';
			this.encode = undefined;
			return;
		}
		const [topic] = topics;
		if (!topic) return;
		const seq = 'seq' in frame ? frame.seq : undefined;
		if (seq !== undefined || this.phase !== 'initial' || this.seq.has(topic)) {
			if (
				typeof seq !== 'number' ||
				!Number.isSafeInteger(seq) ||
				seq <= (this.seq.get(topic) ?? 0)
			) {
				this.failure = 'Missing or stale device broadcast sequence';
				return;
			}
			this.seq.set(topic, seq);
		}
		const { primaryInputId: primary, targetInputId: target } = this.inputs;
		if ('devices' in frame) {
			const devices = devicesMessageSchema
				.safeParse(frame.devices)
				.data?.devices.filter((d) => d.media_class === 'video');
			const camera = devices?.find((d) => d.input_id === target);
			const running = devices?.find((d) => d.input_id === primary);
			if (
				!devices ||
				!running?.device_path.trim() ||
				!this.physical(running) ||
				running.signal === 'absent' ||
				running.lost ||
				(camera && (!camera.device_path.trim() || !this.physical(camera))) ||
				(camera?.signal === 'absent' && this.phase !== 'detach') ||
				camera?.lost ||
				(this.primaryPath && running.device_path !== this.primaryPath) ||
				(camera && this.selectedPath && camera.device_path !== this.selectedPath) ||
				new Set(devices.map((d) => d.device_path)).size !== devices.length ||
				new Set(devices.map((d) => d.input_id)).size !== devices.length ||
				devices.some(
					(d) =>
						d.input_id !== target &&
						(nodeKey(d.input_id) === nodeKey(target) || d.device_path === this.selectedPath),
				)
			) {
				this.failure = 'Invalid physical camera inventory';
				return;
			}
			this.videoDevices = devices;
			this.primaryPath = running.device_path;
			if (this.phase === 'attach' && this.videoPath !== camera?.device_path)
				this.encode = undefined;
			this.videoPath = camera?.device_path;
			if (this.phase === 'detach' && !camera) {
				if (!this.deviceGone) this.encode = undefined;
				this.deviceGone = true;
			} else if (this.deviceGone || (!camera && this.switching()))
				this.failure = 'Unexpected camera transition';
		} else if ('sources' in frame) {
			const snapshot = sourcesMessageSchema.safeParse(frame.sources).data;
			const camera = snapshot?.sources.find((s) => s.id === target);
			const running = snapshot?.sources.find((s) => s.id === primary);
			if (
				!snapshot ||
				(this.hardware !== undefined && snapshot.hardware !== this.hardware) ||
				running?.origin !== 'capture' ||
				!this.physical(running) ||
				running.signal === 'absent' ||
				!running.available ||
				running.lost ||
				!running.devicePath.trim() ||
				(this.sourcePrimaryPath && running.devicePath !== this.sourcePrimaryPath) ||
				new Set(snapshot.sources.map((s) => s.id)).size !== snapshot.sources.length ||
				(camera &&
					(camera.origin !== 'capture' ||
						!this.physical(camera) ||
						camera.devicePath === running.devicePath ||
						camera.previousIds?.some((id) => nodeKey(id) === nodeKey(primary)) ||
						(this.switching() && camera.signal === 'absent') ||
						(this.selectedPath && camera.devicePath !== this.selectedPath))) ||
				snapshot.sources.some(
					(s) =>
						s.origin === 'capture' &&
						s.id !== target &&
						(nodeKey(s.id) === nodeKey(target) ||
							s.previousIds?.some((id) => nodeKey(id) === nodeKey(target)) ||
							s.devicePath === this.selectedPath),
				)
			) {
				this.failure = 'Invalid source inventory or changed device class';
				return;
			}
			this.captures = snapshot.sources.filter((s) => s.origin === 'capture');
			this.hardware = snapshot.hardware;
			this.sourcePrimaryPath = running.devicePath;
			if (this.phase === 'attach' && this.target?.available !== camera?.available)
				this.encode = undefined;
			this.target = camera;
			if (this.phase === 'detach' && (!camera || (!camera.available && camera.lost))) {
				const outcome = camera ? 'lost' : 'removed';
				if (this.sourceGone !== outcome) this.encode = undefined;
				this.sourceGone = outcome;
			} else if (this.sourceGone || (this.switching() && (!camera?.available || camera.lost))) {
				this.failure = 'Unexpected source transition';
			}
		} else if ('status' in frame) {
			const status = liveStatus.safeParse(frame.status).data;
			if (
				!status ||
				status.is_streaming === false ||
				(status.stream_lifecycle && status.stream_lifecycle !== 'streaming')
			) {
				this.failure = 'Stream interrupted';
				return;
			}
			if (status.active_encode === undefined) return;
			if (
				status.active_encode === null &&
				status.is_streaming === true &&
				(this.phase === 'sent' || this.phase === 'accepted')
			) {
				this.encode = undefined;
				return;
			}
			const roster = status.active_encode?.switch_targets;
			if (
				!status.is_streaming ||
				!status.active_encode ||
				!roster ||
				new Set(roster.map((r) => r.input_id)).size !== roster.length
			) {
				this.failure = 'Missing live encode or switch roster';
				return;
			}
			this.encode = status.active_encode;
			return;
		}
		this.reconcileInventories();
	}

	private switching() {
		return this.phase === 'click' || this.phase === 'sent' || this.phase === 'accepted';
	}

	private onAir(id: string) {
		const capture = this.encode?.capture;
		return (
			this.encode?.active_input === id &&
			this.encode.switch_targets?.some((r) => r.input_id === id && r.kind === 'capture') &&
			(!capture ||
				((capture.state === 'normal' || capture.state === 'degraded') &&
					capture.live_inputs.includes(id) &&
					(!capture.active_source || capture.active_source.input_id === id)))
		);
	}

	ready() {
		if (this.failure) throw new Error(this.failure);
		return Boolean(
			this.connected &&
				this.primaryPath &&
				this.primaryPath === this.sourcePrimaryPath &&
				this.onAir(this.inputs.primaryInputId),
		);
	}

	beginAttach() {
		const target = nodeKey(this.inputs.targetInputId);
		if (
			this.phase !== 'initial' ||
			!this.ready() ||
			this.target ||
			this.videoPath !== undefined ||
			this.encode?.switch_targets?.some((r) => nodeKey(r.input_id) === target) ||
			this.encode?.capture?.live_inputs.some((id) => nodeKey(id) === target)
		)
			throw new Error('Missing primary-only baseline');
		this.phase = 'attach';
		this.encode = undefined;
	}

	private attachedNow() {
		return Boolean(
			this.videoPath &&
				this.target?.devicePath === this.videoPath &&
				this.target.available &&
				!this.target.lost &&
				this.target.signal !== 'absent' &&
				this.onAir(this.inputs.primaryInputId) &&
				this.encode?.switch_targets?.some(
					(r) => r.input_id === this.inputs.targetInputId && r.kind === 'capture',
				),
		);
	}

	attached() {
		this.check();
		return this.phase === 'attach' && this.attachedNow();
	}

	beginSwitch() {
		if (!this.attached()) throw new Error('Target not attached');
		this.selectedPath = this.videoPath;
		this.phase = 'click';
	}

	gap() {
		this.check();
		return this.duration;
	}

	active() {
		this.check();
		return Boolean(this.phase === 'accepted' && this.onAir(this.inputs.targetInputId));
	}

	beginDetach() {
		if (!this.active()) throw new Error('Target never became active');
		this.phase = 'detach';
		this.encode = undefined;
	}

	detach() {
		const observation = this.detachObservation();
		if (observation?.continuedInput === 'standby') return;
		return observation;
	}

	// Standby can confirm removal, never recovery of the primary camera.
	detachObservation() {
		this.reconcileInventories();
		this.check();
		if (!this.deviceGone || !this.sourceGone || !this.encode) return;
		const { active_input: active, switch_targets: roster, capture } = this.encode;
		const target = nodeKey(this.inputs.targetInputId);
		if (
			!roster ||
			roster.some((r) => nodeKey(r.input_id) === target) ||
			capture?.live_inputs.some((id) => nodeKey(id) === target)
		)
			return;
		const standby =
			active === 'standby' &&
			(!capture ||
				(capture.state === 'standby' &&
					(!capture.active_source || capture.active_source.input_id === 'standby')));
		if (!standby && !this.onAir(this.inputs.primaryInputId)) return;
		return {
			realDetachLostBroadcast: this.sourceGone === 'lost',
			realDetachRemoved: this.sourceGone === 'removed',
			continuedInput: standby ? 'standby' : this.inputs.primaryInputId,
		};
	}
}

export function detachUi(
	lost: boolean,
	ui: {
		readonly rows: number;
		readonly buttons: number;
		readonly disabled: boolean;
		readonly active: boolean;
	},
) {
	if (ui.active) return;
	if (ui.rows === 0 && ui.buttons === 0) return 'removed';
	if (lost && ui.rows === 1 && ui.buttons === 1 && ui.disabled) return 'lost-disabled';
}

function observeSwitch(page: Page, config: Inputs) {
	const proof = new InputSwitchProof(config);
	page.on('websocket', (socket) => {
		if (!proof.open(socket.url())) return;
		socket.on('close', () => proof.disconnect());
		socket.on('socketerror', () => proof.disconnect());
		function parse(payload: string | Buffer) {
			try {
				return JSON.parse(payload.toString());
			} catch {
				proof.disconnect();
			}
		}
		socket.on('framesent', ({ payload }) => proof.send(parse(payload)));
		socket.on('framereceived', ({ payload }) => proof.receive(parse(payload)));
	});
	return proof;
}

async function authenticateExistingHardware(page: Page, password: string): Promise<void> {
	const header = page.locator('header').first();
	const passwordField = page.locator('#password');
	await expect(header.or(passwordField)).toBeVisible({ timeout: 60_000 });
	await page.evaluate(() => document.getElementById('js-failed')?.remove());
	if (await header.isVisible()) return;
	if (await page.locator('#confirm-password').isVisible()) {
		const { HardwareInputPrerequisiteError } = await import('./input-picker-hardware-config.js');
		throw new HardwareInputPrerequisiteError(
			'The device is in first-run password setup. Provision it before QA; this gate refuses to mutate device credentials.',
		);
	}

	await passwordField.fill(password);
	await page.locator('form button[type="submit"]').click();
	await expect(header).toBeVisible({ timeout: 15_000 });
}

function inputRow(page: Page, inputId: string) {
	return page.locator(`[data-source-switch-row="${inputId}"]`);
}

function switchButton(page: Page, inputId: string) {
	return page.locator(`[data-switch-input="${inputId}"]`);
}

function writePassArtifact(
	artifactPath: string,
	config: Inputs,
	result: {
		readonly switchGapMs: number;
		readonly detachUi: 'lost-disabled' | 'removed';
		readonly deviceClass: HardwareType;
		readonly detached: NonNullable<ReturnType<InputSwitchProof['detach']>>;
	},
): void {
	fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
	fs.writeFileSync(
		artifactPath,
		`${JSON.stringify(
			{
				schemaVersion: 1,
				status: 'passed',
				scope: 'device-status-only',
				deviceClass: result.deviceClass,
				uiOrigin: new URL(config.deviceUrl).origin,
				rpcWebSocketOrigin: expectedSocketOrigin(config.deviceUrl),
				primaryInputId: config.primaryInputId,
				targetInputId: config.targetInputId,
				observed: {
					realAttach: true,
					switchSuccess: true,
					switchGapMs: result.switchGapMs,
					switchGapSource: 'backend-command',
					targetBecameActive: true,
					...result.detached,
					detachUi: result.detachUi,
					continuedStreaming: true,
				},
				generatedAt: new Date().toISOString(),
			},
			null,
			2,
		)}\n`,
		'utf8',
	);
}

export async function runHardwareInputPickerGate(
	{ page }: { readonly page: Page },
	testInfo: TestInfo,
): Promise<void> {
	testInfo.setTimeout(HARDWARE_TEST_TIMEOUT_MS);
	const artifactPath = evidencePath(PASS_ARTIFACT_NAME);
	fs.rmSync(artifactPath, { force: true });
	const { readHardwareInputConfig } = await import('./input-picker-hardware-config.js');
	const config = readHardwareInputConfig();
	const proof = observeSwitch(page, config);

	await page.addInitScript(() => {
		localStorage.removeItem('auth');
		localStorage.setItem('locale', JSON.stringify({ code: 'en' }));
	});
	await page.goto(config.deviceUrl, { waitUntil: 'domcontentloaded' });
	expect(new URL(page.url()).origin).toBe(new URL(config.deviceUrl).origin);
	await authenticateExistingHardware(page, config.password);
	await navigateTo(page, 'live');

	await expect
		.poll(() => proof.ready(), {
			timeout: 15_000,
			message: 'Expected camera inventories and live primary on the device RPC socket',
		})
		.toBe(true);
	const cockpit = page.getByTestId('live-cockpit');
	await expect(cockpit).toBeVisible({ timeout: 15_000 });

	const targetButton = switchButton(page, config.targetInputId);
	const targetRow = inputRow(page, config.targetInputId);
	await expect(targetButton).toHaveCount(0);
	await expect(targetRow).toHaveCount(0);
	proof.beginAttach();

	await expect(targetButton).toBeVisible({ timeout: OPERATOR_ACTION_TIMEOUT_MS });
	await expect
		.poll(() => proof.attached(), {
			timeout: 15_000,
			message: 'Expected the attached camera in devices, sources and the live switch roster',
		})
		.toBe(true);
	await expect(inputRow(page, config.primaryInputId)).toHaveAttribute('data-active', 'true');

	await expect(targetButton).toBeEnabled();
	proof.beginSwitch();
	await targetButton.click();
	await expect.poll(() => proof.gap(), { timeout: 15_000 }).toBeDefined();
	const switchGapMs = proof.gap();
	if (switchGapMs === undefined) throw new Error('Missing backend switch timing');
	expect(switchGapMs).toBeLessThanOrEqual(67);
	const toast = page.getByText(/Switched in \d+ms/i).last();
	await expect(toast).toBeVisible({ timeout: 15_000 });
	await expect(toast).toHaveText(`Switched in ${switchGapMs}ms`);
	await expect.poll(() => proof.active(), { timeout: 15_000 }).toBe(true);
	await expect(targetRow).toBeVisible();
	await expect(targetRow).toHaveAttribute('data-active', 'true', { timeout: 15_000 });

	proof.beginDetach();
	await expect
		.poll(() => proof.detach(), {
			timeout: OPERATOR_ACTION_TIMEOUT_MS,
			message: 'Expected physical removal and a fresh streaming roster with the primary active',
		})
		.toBeDefined();
	const readUi = async () => {
		const rows = await targetRow.count();
		const buttons = await targetButton.count();
		const active = rows === 1 && (await targetRow.getAttribute('data-active')) !== 'false';
		const disabled = buttons === 1 && (await targetButton.isDisabled());
		const detached = proof.detach();
		return (
			detached && detachUi(detached.realDetachLostBroadcast, { rows, buttons, active, disabled })
		);
	};
	await expect.poll(readUi, { timeout: 15_000 }).toBeDefined();
	const ui = await readUi();
	if (ui === 'lost-disabled') {
		await expect(targetRow).toBeVisible();
		await expect(targetButton).toBeDisabled();
	} else {
		await expect(targetRow).toHaveCount(0);
		await expect(targetButton).toHaveCount(0);
	}
	await expect(cockpit).toBeVisible();
	if (!ui || ui !== (await readUi())) throw new Error('Unstable target after detach');
	await finalizeHardwareReceipt(testInfo, { artifactPath, config, proof, switchGapMs, ui });
}

export async function finalizeHardwareReceipt(
	testInfo: Pick<TestInfo, 'attach' | 'status'>,
	{
		artifactPath,
		config,
		proof,
		switchGapMs,
		ui,
	}: {
		readonly artifactPath: string;
		readonly config: Inputs;
		readonly proof: InputSwitchProof;
		readonly switchGapMs: number;
		readonly ui: 'lost-disabled' | 'removed';
	},
) {
	try {
		const detached = proof.detach();
		if (!detached) throw new Error('Lost stream continuity before evidence write');
		// Reporters can retain a copy even when the enclosing test fails.
		await testInfo.attach('input-picker-hardware', {
			body: JSON.stringify({
				status: 'provisional',
				scope: 'device-status-only',
				primaryInputId: config.primaryInputId,
				targetInputId: config.targetInputId,
			}),
			contentType: 'application/json',
		});
		expect(proof.detach()).toEqual(detached);
		if (testInfo.status && testInfo.status !== 'passed')
			throw new Error('Hardware test interrupted before evidence write');
		writePassArtifact(artifactPath, config, {
			deviceClass: proof.deviceClass,
			switchGapMs,
			detachUi: ui,
			detached,
		});
	} catch (error) {
		fs.rmSync(artifactPath, { force: true });
		throw error;
	}
}
