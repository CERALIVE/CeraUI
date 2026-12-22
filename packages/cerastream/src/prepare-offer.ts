import { ATTEMPT_SCOPED_START_FEATURE, PREPARE_START_FENCE_FEATURE } from './constants.js';
import { CerastreamConnectionError } from './errors.js';
import type { GetCapabilitiesResult } from './messages.js';
import { type FencePrepareParams, fencePrepareParamsSchema } from './start-attempt.js';

/** Lifetime is one handshaked socket. Ordinary reads after a claim return null. */
export class PrepareOffer {
	private scoped = false;
	private fenced = false;
	private claimed = false;
	private key: FencePrepareParams | undefined;

	constructor(private readonly instance: string | undefined) {}

	negotiate(caps: GetCapabilitiesResult): boolean {
		this.scoped = false;
		const scoped = caps.features?.includes(ATTEMPT_SCOPED_START_FEATURE) === true;
		const fenced = caps.features?.includes(PREPARE_START_FENCE_FEATURE) === true;
		if ((!fenced && (this.fenced || caps.prepare_handle !== undefined)) || (fenced && !scoped))
			throw new CerastreamConnectionError('Inconsistent Prepare negotiation');
		this.fenced = fenced;
		if (fenced && caps.prepare_handle != null) {
			const key = fencePrepareParamsSchema.parse({
				instance_id: this.instance,
				prepare_handle: caps.prepare_handle,
			});
			if (this.key && key.prepare_handle !== this.key.prepare_handle)
				throw new CerastreamConnectionError('Prepare handle changed on the issuing socket');
			this.key = key;
		}
		this.scoped = scoped && (!fenced || caps.prepare_handle != null);
		return scoped;
	}

	claim(): FencePrepareParams | undefined {
		if (!this.scoped || (this.fenced && (this.claimed || !this.key)))
			throw new CerastreamConnectionError(
				'No usable Prepare offer on this socket',
				undefined,
				'lost',
			);
		this.claimed = true;
		return this.key;
	}

	canFence(instance: string): boolean {
		return this.instance === instance && !this.claimed;
	}
}
