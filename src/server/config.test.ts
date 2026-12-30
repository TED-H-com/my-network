import { describe, expect, it, vi } from "vitest";
import { AppError } from "../shared/errors.ts";
import { loadConfig } from "./config.ts";
import * as routes from "./container-gateways.ts";

describe("loadConfig", () => {
	it("adds distinct gateways to loopback only in the marked image", () => {
		using gateways = vi.spyOn(routes, "containerGateways");
		gateways.mockReturnValue(["172.21.0.1", "172.21.0.1", "fe80::1"]);
		const local = { trustedProxies: ["127.0.0.1", "::1"], trustedProxiesSource: "default" };
		expect(loadConfig({})).toMatchObject(local);
		expect(loadConfig({ MYNETWORK_CONTAINER: "0" })).toMatchObject(local);
		expect(gateways).not.toHaveBeenCalled();
		expect(loadConfig({ MYNETWORK_CONTAINER: "1" })).toMatchObject({
			trustedProxies: ["127.0.0.1", "::1", "172.21.0.1", "fe80::1"],
			trustedProxiesSource: "container gateway",
		});
		gateways.mockReturnValue([]);
		expect(loadConfig({ MYNETWORK_CONTAINER: "1" })).toMatchObject(local);
	});

	it("uses only configured proxies, including an empty list, without reading routes", () => {
		using gateways = vi.spyOn(routes, "containerGateways");
		const config = (value: string) =>
			loadConfig({ MYNETWORK_CONTAINER: "1", MYNETWORK_TRUSTED_PROXIES: value });
		expect(config("192.0.2.0/24, 2001:db8::1")).toMatchObject({
			trustedProxies: ["192.0.2.0/24", "2001:db8::1"],
			trustedProxiesSource: "configured",
		});
		expect(config("")).toMatchObject({ trustedProxies: [], trustedProxiesSource: "configured" });
		expect(() => config("192.0.2.0/33")).toThrow(/MYNETWORK_TRUSTED_PROXIES/);
		expect(gateways).not.toHaveBeenCalled();
	});

	it("defaults to a private local setup", () => {
		const config = loadConfig({});
		expect(config.backend).toBe("local");
		expect(config.host).toBe("127.0.0.1");
		expect(config.port).toBe(8787);
		expect(config.supabase).toBeNull();
		expect(config.ai).toEqual({ provider: null, model: null, apiKey: null, baseUrl: null });
		expect(config.maxUploadBytes).toBe(25 * 1024 * 1024);
		// Face models are fetched without being asked for, unless the installation says otherwise.
		expect(config.faceModels).toBe("auto");
	});

	it("allows a separate limit for streamed restores", () => {
		expect(loadConfig({}).maxRestoreBytes).toBe(4096 * 1024 ** 2);
		expect(loadConfig({ MYNETWORK_MAX_RESTORE_MB: " " }).maxRestoreBytes).toBe(4096 * 1024 ** 2);
		const config = loadConfig({ MYNETWORK_MAX_RESTORE_MB: "1.5" });
		expect(config.maxRestoreBytes).toBe(1.5 * 1024 ** 2);
		expect(config.maxUploadBytes).toBe(25 * 1024 ** 2);
		for (const value of ["0", "-1", "lots", "1e20"]) {
			expect(() => loadConfig({ MYNETWORK_MAX_RESTORE_MB: value })).toThrow(
				/MYNETWORK_MAX_RESTORE_MB/,
			);
		}
	});

	it("reads how the face models are to be provided", () => {
		expect(loadConfig({ MYNETWORK_FACE_MODELS: "manual" }).faceModels).toBe("manual");
		expect(loadConfig({ MYNETWORK_FACE_MODELS: "off" }).faceModels).toBe("off");
		expect(loadConfig({ MYNETWORK_FACE_MODELS: "" }).faceModels).toBe("auto");
		expect(loadConfig({ MYNETWORK_FACE_MODELS: "off" }, { faceModels: "manual" }).faceModels).toBe(
			"manual",
		);
		expect(() => loadConfig({ MYNETWORK_FACE_MODELS: "sometimes" })).toThrow(
			/MYNETWORK_FACE_MODELS/,
		);
		expect(loadConfig({ MYNETWORK_MODEL_DIR: "/srv/models" }).modelDir).toBe("/srv/models");
	});

	it("treats empty variables as unset", () => {
		const config = loadConfig({ MYNETWORK_PORT: "", MYNETWORK_AI_PROVIDER: " " });
		expect(config.port).toBe(8787);
		expect(config.ai.provider).toBeNull();
	});

	it("reads the Supabase backend and requires its three settings", () => {
		expect(() => loadConfig({ MYNETWORK_BACKEND: "supabase" })).toThrow(AppError);
		const config = loadConfig({
			MYNETWORK_BACKEND: "supabase",
			MYNETWORK_SUPABASE_URL: "http://127.0.0.1:54321",
			MYNETWORK_SUPABASE_SERVICE_KEY: "service-key",
			MYNETWORK_SUPABASE_DB_URL: "postgresql://postgres:postgres@127.0.0.1:54322/postgres",
			MYNETWORK_SUPABASE_OWNER_EMAIL: "Owner@Example.com",
		});
		expect(config.supabase).toEqual({
			url: "http://127.0.0.1:54321",
			serviceKey: "service-key",
			dbUrl: "postgresql://postgres:postgres@127.0.0.1:54322/postgres",
			schema: "mynetwork",
			bucket: "my-network",
			ownerEmail: "owner@example.com",
		});
	});

	it("rejects malformed values with the variable name", () => {
		expect(() => loadConfig({ MYNETWORK_PORT: "99999" })).toThrow(/MYNETWORK_PORT/);
		expect(() => loadConfig({ MYNETWORK_TIME_ZONE: "Mars/Olympus" })).toThrow(/time zone/);
		expect(() => loadConfig({ MYNETWORK_SUPABASE_SCHEMA: "bad-name;drop" })).toThrow(/SCHEMA/);
	});

	it("lets explicit overrides win over the environment", () => {
		const config = loadConfig({ MYNETWORK_PORT: "9000" }, { port: 0, dataDir: "/tmp/x" });
		expect(config.port).toBe(0);
		expect(config.dataDir).toBe("/tmp/x");
		expect(config.modelDir).toBe("/tmp/x/models");
	});
});

it.each(["GOOGLE", "LINE", "RELEASES"])(
	"restricts the %s test origin to literal HTTP loopback and a port",
	(provider) => {
		const origin = (value?: string) => {
			const config = loadConfig({ [`MYNETWORK_TEST_${provider}_ORIGIN`]: value });
			if (provider === "RELEASES") return config.releasesTestOrigin;
			return provider === "LINE" ? config.lineTestOrigin : config.googleTestOrigin;
		};
		expect(origin()).toBeNull();
		expect(origin(" ")).toBeNull();
		expect(origin("http://127.0.0.1:4010")).toBe("http://127.0.0.1:4010");
		for (const invalid of [
			"https://127.0.0.1:4010",
			"http://localhost:4010",
			"http://127.0.0.1",
			"http://127.0.0.1:80/",
			"http://127.0.0.1:80@example.test",
			"http://127.0.0.2:80",
			"http://127x0x0x1:80",
			"http://127.0.0.1:test",
		])
			expect(() => origin(invalid)).toThrow(/ORIGIN/);
	},
);
