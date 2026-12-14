/**
 * Test helper: validate a value against the vendored upstream UCP JSON Schemas
 * (`src/lib/channels/ucp/v<version>/schemas`, see the `SOURCE` file there).
 *
 * Uses the Ajv 2020-12 engine bundled in `@modelcontextprotocol/server`
 * (`validators/ajv`), so no extra dependency. The SDK only exposes a
 * single-schema `getValidator`, while the UCP schemas `$ref` each other across
 * files, so the helper registers every vendored file on the provider's
 * underlying Ajv instance and compiles by `$id`.
 */
import { readdirSync, readFileSync, statSync } from "fs";
import path from "path";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";

interface AjvInstance {
	addSchema(schema: object): unknown;
	getSchema(keyRef: string): (((value: unknown) => boolean) & { errors?: unknown[] | null }) | undefined;
	errorsText(errors?: unknown[] | null): string;
}

/**
 * Upstream `discovery/profile_schema.json` declares
 * `$id: https://ucp.dev/schemas/discovery/profile.json` but references
 * `../schemas/ucp.json`, a path relative to its location in the repo's
 * `source/` tree. Re-base that one `$id` so the reference resolves to
 * `https://ucp.dev/schemas/ucp.json`. The file on disk stays untouched.
 */
const ID_REBASE: Record<string, string> = {
	"https://ucp.dev/schemas/discovery/profile.json": "https://ucp.dev/discovery/profile.json",
};

function schemaDir(version: string): string {
	return path.join(process.cwd(), "src", "lib", "channels", "ucp", `v${version}`, "schemas");
}

/** JSON Schemas only: `services/` holds OpenAPI / OpenRPC documents without `$id`. */
function listJson(dir: string, root = true): string[] {
	return readdirSync(dir).flatMap((name) => {
		const full = path.join(dir, name);
		if (statSync(full).isDirectory()) return root && name === "services" ? [] : listJson(full, false);
		return name.endsWith(".json") ? [full] : [];
	});
}

const engines = new Map<string, { ajv: AjvInstance; idByPath: Map<string, string> }>();

function engineFor(version: string) {
	const cached = engines.get(version);
	if (cached) return cached;

	// The provider builds its 2020-12 engine lazily behind a private getter.
	const provider = new AjvJsonSchemaValidator();
	const ajv = (provider as unknown as { ajv: AjvInstance }).ajv;
	const dir = schemaDir(version);
	const idByPath = new Map<string, string>();
	for (const file of listJson(dir)) {
		const schema = JSON.parse(readFileSync(file, "utf8")) as { $id?: string };
		if (!schema.$id) throw new Error(`Vendored schema without $id: ${file}`);
		const id = ID_REBASE[schema.$id] ?? schema.$id;
		ajv.addSchema({ ...schema, $id: id });
		idByPath.set(path.relative(dir, file).split(path.sep).join("/"), id);
	}
	const engine = { ajv, idByPath };
	engines.set(version, engine);
	return engine;
}

/**
 * Validate `value` against `schemaPath` (a path inside the vendored schema
 * tree, optionally with a JSON-pointer fragment), e.g.
 * `validateUcp("2026-04-08", "discovery/profile_schema.json#/$defs/business_profile", profile)`.
 */
export function validateUcp(
	version: string,
	schemaPath: string,
	value: unknown,
): { valid: boolean; errors: string } {
	const { ajv, idByPath } = engineFor(version);
	const [file, fragment] = schemaPath.split("#");
	const id = idByPath.get(file ?? "");
	if (!id) throw new Error(`No vendored schema ${file} for UCP ${version}`);
	const validate = ajv.getSchema(fragment ? `${id}#${fragment}` : id);
	if (!validate) throw new Error(`Cannot compile ${schemaPath} for UCP ${version}`);
	const valid = validate(value);
	return { valid, errors: valid ? "" : ajv.errorsText(validate.errors) };
}
