// Match emitted properties and markup, not minified function names. The device
// build must still contain each marker or its absence in federation proves nothing.
export const liveEncoderMarkers = [
	/\bnativeModes\b/,
	/\.liveProgram\.session\b/,
	/encoder-apply-choice/,
];
