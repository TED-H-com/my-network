import { describe, expect, it } from "vitest";
import { ApiError } from "../data/client.ts";
import { translate } from "../i18n/index.tsx";
import { signInError } from "./Login.tsx";
import { passphraseProblem } from "./Setup.tsx";

const t = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) =>
	translate("en", key, params);

describe("sign-in messages", () => {
	it("says what the server refused, in the owner's words", () => {
		const wrong = new ApiError("unauthorized", "Wrong passphrase", 401, {
			reason: "invalid_credentials",
		});
		expect(signInError(t, wrong, false)).toBe("That passphrase is not right.");
		expect(signInError(t, wrong, true)).toBe("Wrong email or password.");
		const code = new ApiError("unauthorized", "bad code", 401, { reason: "invalid_setup_code" });
		expect(signInError(t, code, false)).toMatch(/setup code is not valid/);
		const limited = new ApiError("rate_limited", "slow down", 429, { retryAfterSeconds: 610 });
		expect(signInError(t, limited, false)).toBe("Too many attempts. Try again in 11 minutes.");
		const limitedSoon = new ApiError("rate_limited", "slow down", 429);
		expect(signInError(t, limitedSoon, false)).toBe("Too many attempts. Try again in a moment.");
		expect(signInError(t, new Error("offline"), false)).toBe("Could not finish: offline");
	});

	it("checks a new passphrase before sending it", () => {
		expect(passphraseProblem("短", "短", 4)).toBe("too_short");
		expect(passphraseProblem("我的通行密語", "我的通行密語", 4)).toBeNull();
		expect(passphraseProblem("我的通行密語", "我的通行密話", 4)).toBe("mismatch");
	});
});
