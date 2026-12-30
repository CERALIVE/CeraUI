import orangePi5Plus from './orange-pi-5-plus';
import rock5bPlus from './rock-5b-plus';

export type PortPath = {
	readonly controller: string;
	readonly port: string;
	readonly rootSide?: 'usb2' | 'usb3';
};

export type BoardPort = {
	readonly id: string;
	readonly place: 'socket' | 'built-in';
	/** First path supplies the stable display name, regardless of the active companion. */
	readonly paths: readonly [PortPath, ...PortPath[]];
	/** A device can use an unverified path. Never infer vacancy from these paths. */
	readonly partial?: true;
	readonly nameKey?: string;
};

export type BoardProfile = {
	readonly compatible: string;
	readonly title: string;
	readonly ports: readonly BoardPort[];
};

// Only register boards with verified idle captures.
export const boardProfiles: readonly BoardProfile[] = [rock5bPlus, orangePi5Plus];
