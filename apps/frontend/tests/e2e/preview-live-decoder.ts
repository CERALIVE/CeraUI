// Both functions run inside the browser. Keep them self-contained for evaluate().
export async function decodeReferenceFrame(codec: string): Promise<void> {
	// Independent Annex B IDR, not supplied to the application. Generated with:
	// ffmpeg -f lavfi -i color=red:s=320x180:r=15 -frames:v 1 -c:v libx264 -threads 1
	//   -profile:v baseline -level 1.3 -bsf:v filter_units=remove_types=6 -f h264 - | base64
	const idr =
		'AAAAAWdCwA3ZAUGfnwEQAAADABAAAAMB4PFCpIAAAAABaMuDyyAAAAFliIQL8RigACRzHAAEQ2OAAJrU' +
		'nJycnJycnJycnJycnJycnJycn' + 'X'.repeat(220) + 'g==';
	const config = { codec, codedWidth: 320, codedHeight: 180 };
	if (typeof VideoDecoder !== 'function' || !(await VideoDecoder.isConfigSupported(config)).supported) {
		throw new Error(`Required WebCodecs decoder unavailable: ${codec}`);
	}

	const frames: string[] = [];
	let failure: DOMException | undefined;
	const decoder = new VideoDecoder({
		output(frame) {
			frames.push(`${frame.displayWidth}x${frame.displayHeight}`);
			frame.close();
		},
		error(error) {
			failure = error;
		},
	});
	try {
		decoder.configure(config);
		const data = Uint8Array.from(atob(idr), (byte) => byte.charCodeAt(0));
		decoder.decode(new EncodedVideoChunk({ type: 'key', timestamp: 0, data }));
		await decoder.flush();
		if (failure) throw failure;
		if (frames.length !== 1 || frames[0] !== '320x180') {
			throw new Error(`Expected one decoded ${codec} reference frame, got [${frames}]`);
		}
	} finally {
		if (decoder.state !== 'closed') decoder.close();
	}
}

export async function requireMovingPicture(canvas: Element): Promise<void> {
	if (!(canvas instanceof HTMLCanvasElement)) throw new Error('Missing preview canvas');
	const ctx = canvas.getContext('2d');
	if (!ctx) throw new Error('Missing preview 2D context');
	const preview = canvas.closest('[data-testid="preview"]');
	const deadline = performance.now() + 5000;
	let first: Uint8ClampedArray | undefined;
	while (performance.now() < deadline) {
		if (!canvas.isConnected || preview?.getAttribute('data-status') !== 'live' ||
			preview.getAttribute('data-tier') !== 'webcodecs') {
			throw new Error('Preview left the live WebCodecs tier');
		}
		if (canvas.width !== 320 || canvas.height !== 180) {
			throw new Error(`Unexpected preview size: ${canvas.width}x${canvas.height}`);
		}
		if (!canvas.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
			throw new Error('Preview canvas hidden during decode');
		}
		// Map the interior of the object-contain picture, not the clipped
		// corners, letterbox or badge. Count only points visible in both frames.
		const rect = canvas.getBoundingClientRect();
		const scale = Math.min(rect.width / 320, rect.height / 180);
		const left = rect.left + (rect.width - 320 * scale) / 2;
		const top = rect.top + (rect.height - 180 * scale) / 2;
		const pixels = ctx.getImageData(0, 0, 320, 180).data;
		let visible = false;
		let coloured = false;
		let changed = 0;
		for (let y = 45; y < 135; y += 8) {
			for (let x = 80; x < 240; x += 8) {
				const i = (y * 320 + x) * 4;
				if (pixels[i + 3] !== 255) continue;
				const hit = document.elementFromPoint(left + (x + 0.5) * scale, top + (y + 0.5) * scale);
				if (hit !== canvas) {
					pixels[i + 3] = 0; // Mask only this private readback, never the canvas.
					continue;
				}
				visible = true;
				if (pixels[i] > pixels[i + 1] + 64) coloured = true;
				if (first?.[i + 3] !== 255) continue;
				const delta = Math.max(
					Math.abs(pixels[i] - first[i]),
					Math.abs(pixels[i + 1] - first[i + 1]),
					Math.abs(pixels[i + 2] - first[i + 2]),
				);
				if (delta >= 32) changed++;
			}
		}
		// All 435 distinct testsrc2 frame pairs change at least seven grid
		// points by 32 RGB levels. Leave room for decoder colour conversion.
		if (!visible) throw new Error('No visible preview pixels');
		if (coloured && changed >= 4) return;
		if (coloured && !first) first = pixels;
		await new Promise(requestAnimationFrame);
	}
	throw new Error('No changing H.264 picture painted on preview canvas');
}
