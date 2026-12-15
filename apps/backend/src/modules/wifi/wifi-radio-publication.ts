import type { WifiInterface } from "@ceraui/rpc/schemas";
import type { BaseWifiInterface } from "./wifi-interfaces.ts";
import type { RadioIdentity } from "./wifi-radio-identity.ts";

const observationByRow = new WeakMap<
	BaseWifiInterface,
	number | symbol | undefined
>();

let publicationListener: (() => void) | undefined;

export function setWifiRadioPublicationListener(listener: () => void): void {
	publicationListener = listener;
}

export function notifyWifiRadioPublication(): void {
	publicationListener?.();
}

export function invalidateWifiRadioRow(
	row: BaseWifiInterface,
	observation: number | undefined,
): void {
	observationByRow.set(row, observation);
}

export function suspendWifiRadioRow(row: BaseWifiInterface): () => void {
	const previous = observationByRow.get(row);
	const suspended = Symbol();
	observationByRow.set(row, suspended);
	return () => {
		if (observationByRow.get(row) === suspended) {
			observationByRow.set(row, previous);
		}
	};
}

export function projectWifiRadioIncarnation(
	row: BaseWifiInterface,
	evidence: RadioIdentity | undefined,
): string | undefined {
	return evidence?.row === row &&
		evidence.lifetime !== undefined &&
		evidence.observation !== undefined &&
		observationByRow.get(row) === evidence.observation
		? evidence.incarnation
		: undefined;
}

type PublishedWifiIncarnation = (
	ifname: string,
	ifindex: number,
) => string | undefined;
let readIncarnation: PublishedWifiIncarnation | undefined;

export function setPublishedWifiIncarnationReader(
	reader: PublishedWifiIncarnation,
) {
	readIncarnation = reader;
}

export function publishedWifiIncarnation(ifname: string, ifindex: number) {
	return readIncarnation?.(ifname, ifindex);
}

export function wifiDisplayMetadata(
	permanentMac: string | undefined,
	usb: boolean | undefined,
): Pick<WifiInterface, "usb" | "addressSuffix"> {
	return {
		...(usb === undefined ? {} : { usb }),
		...(permanentMac
			? {
					addressSuffix: permanentMac
						.replaceAll(":", "")
						.slice(-4)
						.toLowerCase(),
				}
			: {}),
	};
}

export function projectWifiRadioPublication(
	row: BaseWifiInterface,
	evidence: RadioIdentity | undefined,
) {
	const incarnation = projectWifiRadioIncarnation(row, evidence);
	if (incarnation === undefined || evidence === undefined) return undefined;
	return {
		...wifiDisplayMetadata(evidence.permanentMac, evidence.usb),
		incarnation,
	};
}

export function captureWifiRadioPublication(
	rows: readonly BaseWifiInterface[],
	evidence: ReadonlyMap<string, RadioIdentity>,
) {
	const before = new Map(
		rows.map((row) => [
			row.ifname,
			projectWifiRadioPublication(row, evidence.get(row.ifname)),
		]),
	);
	return (
		currentRows: readonly BaseWifiInterface[],
		currentEvidence: ReadonlyMap<string, RadioIdentity>,
	) =>
		currentRows.some((row) => {
			const previous = before.get(row.ifname);
			const current = projectWifiRadioPublication(
				row,
				currentEvidence.get(row.ifname),
			);
			return (
				previous?.incarnation !== current?.incarnation ||
				previous?.usb !== current?.usb ||
				previous?.addressSuffix !== current?.addressSuffix
			);
		});
}
