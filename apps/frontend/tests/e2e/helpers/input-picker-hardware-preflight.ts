import fs from 'node:fs';
import path from 'node:path';

import { evidencePath } from './index.js';
import { readHardwareInputConfig } from './input-picker-hardware-config.js';

const FRONTEND = path.resolve(import.meta.dirname, '../../..');
const HARDWARE_ARTIFACTS = [
	evidencePath('input-picker-hardware.json'),
	path.join(FRONTEND, 'input-picker-hardware-report.json'),
	// Clear pre-rename receipts too, but never use them as proof.
	evidencePath('input-picker-rock5b-hardware.json'),
	path.join(FRONTEND, 'input-picker-rock5b-report.json'),
];

function configuredReportArtifact(): string | undefined {
	const configured = process.env.PLAYWRIGHT_JSON_OUTPUT_NAME?.trim();
	if (configured === undefined || configured.length === 0) return undefined;
	return path.resolve(process.cwd(), configured);
}

export function clearInputPickerHardwareArtifacts(): void {
	const artifacts = new Set(HARDWARE_ARTIFACTS);
	const configuredReport = configuredReportArtifact();
	if (configuredReport !== undefined) artifacts.add(configuredReport);
	for (const artifact of artifacts) fs.rmSync(artifact, { force: true });
}

export function prepareDedicatedInputPickerHardwareRun(): void {
	clearInputPickerHardwareArtifacts();
	void readHardwareInputConfig();
}
