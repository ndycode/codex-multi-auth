import { promises as fs } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadApiRoutes, type ApiRouteCredential } from "../lib/api-route-store.js";
import { runApiLoginMenu } from "../lib/codex-manager/api-login-menu.js";
import { ApiModelRuntime } from "../lib/runtime/api-model-runtime.js";
import { removeWithRetry } from "./helpers/remove-with-retry.js";

function route(id = "fixture"): ApiRouteCredential {
	return {
		id,
		label: id,
		kind: "api",
		region: "us",
		apiKey: "fixture",
		enabled: true,
		priority: 9,
		visibleModels: ["fixture"],
	};
}

it.each(["api", "zdr", "psp"] as const)("defaults new %s models to images and honors text-only overrides", async (kind) => {
	const runtime = new ApiModelRuntime(async () => Response.json({ data: [{ id: "fixture" }] }));
	const target = { ...route(), kind };
	const [catalog] = await runtime.catalogs([target]);
	expect(catalog?.models[0]?.input_modalities).toEqual(["text", "image"]);
	const [restricted] = runtime.warmCatalogs([{ ...target, modelInputModalities: { fixture: ["text"] } }]);
	expect(restricted?.models[0]?.input_modalities).toEqual(["text"]);
	const [profile] = runtime.warmCatalogs([{ ...target, modelProfiles: { fixture: { input_modalities: ["text"] } } }]);
	expect(profile?.models[0]?.input_modalities).toEqual(["text"]);
});

it("starts with images enabled and saves a text-only opt-out", async () => {
	const choices = [
		"fixture",
		"metadata",
		"model:fixture",
		"image_input",
		"save",
		"back",
	];
	const save = vi.fn(async (routes: ApiRouteCredential[]) => routes);
	await runApiLoginMenu({
		load: async () => [route()],
		save,
		log: vi.fn(),
		select: async (items) => {
			const choice = choices.shift();
			if (choice === "image_input")
				expect(items.find(item => item.value === choice)?.label).toContain("[x]");
			return items.some((item) => item.value === choice) ? (choice ?? null) : null;
		},
	});
	expect(save.mock.calls[0]?.[0]?.[0]).toMatchObject({
		modelInputModalities: { fixture: ["text"] },
	});
});

it("honors modelProfiles text-only fallback and explicit modelInputModalities precedence in the metadata menu", async () => {
	// 1. Profile-only text-only model starts unchecked and stays text-only on save without toggling.
	const profileChoices = ["fixture", "metadata", "model:fixture", "save", "back"];
	const profileSave = vi.fn(async (routes: ApiRouteCredential[]) => routes);
	let profileLabel = "";
	await runApiLoginMenu({
		load: async () => [
			{ ...route(), modelProfiles: { fixture: { input_modalities: ["text"] } } },
		],
		save: profileSave,
		log: vi.fn(),
		select: async (items) => {
			const choice = profileChoices.shift();
			if (choice === "save") {
				profileLabel = items.find((item) => item.value === "image_input")?.label ?? "";
			}
			return items.some((item) => item.value === choice) ? (choice ?? null) : null;
		},
	});
	expect(profileLabel).toContain("[ ]");
	expect(profileSave.mock.calls[0]?.[0]?.[0]?.modelInputModalities).toBeUndefined();
	expect(profileSave.mock.calls[0]?.[0]?.[0]?.modelProfiles).toEqual({
		fixture: { input_modalities: ["text"] },
	});

	// 2. Explicit modelInputModalities takes precedence over a conflicting text-only modelProfiles entry.
	const overrideChoices = ["fixture", "metadata", "model:fixture", "save", "back"];
	const overrideSave = vi.fn(async (routes: ApiRouteCredential[]) => routes);
	let overrideLabel = "";
	await runApiLoginMenu({
		load: async () => [
			{
				...route(),
				modelProfiles: { fixture: { input_modalities: ["text"] } },
				modelInputModalities: { fixture: ["text", "image"] },
			},
		],
		save: overrideSave,
		log: vi.fn(),
		select: async (items) => {
			const choice = overrideChoices.shift();
			if (choice === "save") {
				overrideLabel = items.find((item) => item.value === "image_input")?.label ?? "";
			}
			return items.some((item) => item.value === choice) ? (choice ?? null) : null;
		},
	});
	expect(overrideLabel).toContain("[x]");
	expect(overrideSave.mock.calls[0]?.[0]?.[0]).toMatchObject({
		modelInputModalities: { fixture: ["text", "image"] },
	});
});

it("uses the declared input capability when documentation is unavailable", async () => {
	const root = await fs.mkdtemp(join(tmpdir(), "api-declared-image-"));
	try {
		const file = join(root, "routes.json");
		await fs.writeFile(
			file,
			JSON.stringify({
				version: 3,
				routes: [
					{
						...route("declared"),
						modelInputModalities: { fixture: ["text", "image"] },
					},
					route("default"),
				],
			}),
		);
		const routes = await loadApiRoutes(file);
		const runtime = new ApiModelRuntime(
			async () => Response.json({ data: [{ id: "fixture" }] }),
			Date.now,
			undefined,
			async (models) => models.map((model) => ({ ...model, input_modalities: ["text"] })),
		);
		const catalogs = await runtime.catalogs(routes, false, false, true);
		expect(catalogs[0]?.models[0]).toMatchObject({
			input_modalities: ["text", "image"],
			capability_metadata_source: "operator",
		});
		expect(catalogs[1]?.models[0]?.input_modalities).toEqual(["text"]);
	} finally {
		await removeWithRetry(root, { recursive: true, force: true });
	}
});
