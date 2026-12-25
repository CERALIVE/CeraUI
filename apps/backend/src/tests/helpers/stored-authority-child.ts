// Child of stored-authority-process.test.ts. Both modules read their file when they
// load. A throwaway instance loads the files they import before the test, and the
// instance under test reads what the test has stored since.
import { writeFileSync } from "node:fs";
import { call } from "@orpc/server";
import { importReadyInput } from "./import-ready-child.ts";

const [, , name] = process.argv;
const path =
	name === "setup"
		? "../../modules/setup.ts"
		: "../../rpc/procedures/auth.procedure.ts";
const grant = () => writeFileSync("grant", "yes");

await import(`${path}?dependencies`);
const token = await importReadyInput();
const loaded = await import(path);
if (name === "setup") {
	if (loaded.setup.apt_update_enabled) grant();
} else {
	loaded.setPasswordHash("test-hash");
	await call(
		loaded.loginProcedure,
		{ token },
		{ context: { authenticate: grant } },
	);
}
