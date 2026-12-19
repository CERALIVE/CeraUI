/** Read options shared by every `$persist` setting. */
export const savedSetting = {
	// A saved `null` is no setting: the store starts from its default, not null.
	storageRead(key: string): string | undefined {
		const raw = globalThis.window?.localStorage.getItem(key);
		return raw && raw.trim() !== "null" ? raw : undefined;
	},
};
