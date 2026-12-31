import { useQuery } from "@tanstack/react-query";
import { Copy, KeyRound, Monitor } from "lucide-react";
import { useContext, useRef, useState } from "react";
import {
	type ApiToken,
	type ApiTokenCreate,
	apiTokenCreateSchema,
	type DeviceSession,
} from "../../../shared/api.ts";
import { SessionContext } from "../../app/AuthGate.tsx";
import { admin } from "../../data/admin.ts";
import { queryKeys } from "../../data/keys.ts";
import { timestamp, useLanguage, useT } from "../../i18n/index.tsx";
import { signInError } from "../../pages/Login.tsx";
import { passphraseProblem } from "../../pages/Setup.tsx";
import { useFocusOnChange } from "../../ui/focus.ts";
import {
	Badge,
	Button,
	Card,
	EmptyState,
	Select,
	TextArea,
	TextField,
	useConfirm,
	useToast,
} from "../../ui/index.ts";
import { sharedFailure } from "../../ui/recoveryFocus.tsx";
import { TextLimitScope } from "../../ui/textLimits.tsx";
import { Failure, Loaded, Save, signOutDescription, useAction, useOnline } from "./common.tsx";
import { deviceLabel, mcpConfig } from "./logic.ts";

export function CopyField({
	label,
	value,
	multiline = false,
}: {
	label: string;
	value: string;
	multiline?: boolean;
}) {
	const t = useT();
	const ref = useRef<HTMLTextAreaElement>(null);
	const { showToast } = useToast();
	return (
		<div className="grid min-w-0 grid-cols-1 gap-2">
			<TextArea
				ref={ref}
				readOnly
				label={label}
				spellCheck={false}
				rows={multiline ? 11 : 3}
				className="font-mono text-sm"
				value={value}
				onFocus={(e) => e.target.select()}
			/>
			<Button
				variant="secondary"
				className="justify-self-start"
				leadingIcon={Copy}
				aria-label={t("admin.copyLabel", { label })}
				onClick={async () => {
					try {
						await navigator.clipboard.writeText(value);
						showToast({ message: (translate) => translate("admin.copied"), variant: "success" });
					} catch {
						ref.current?.focus();
						ref.current?.select();
						showToast({ message: (translate) => translate("admin.manualCopy") });
					}
				}}
			>
				{t("admin.copy")}
			</Button>
		</div>
	);
}

function TokenRow({ token, onEnd }: { token: ApiToken; onEnd: () => void }) {
	const t = useT();
	const { language } = useLanguage();
	const confirm = useConfirm();
	const online = useOnline();
	const revoke = useAction(() => admin.revoke(token.id));
	const remove = useAction(() => admin.deleteToken(token.id));
	const busy = revoke.isPending || remove.isPending;
	return (
		<div className="grid gap-2 py-4">
			<div className="flex flex-wrap items-center gap-2">
				<strong>{token.name}</strong>
				<Badge>{t(`admin.${token.scope}`)}</Badge>
				{token.revokedAt && <Badge tone="warning">{t("admin.revoked")}</Badge>}
			</div>
			<p>
				{token.prefix}… · {timestamp(token.createdAt, language)}
			</p>
			{token.lastUsedAt && (
				<p>{t("admin.used", { when: timestamp(token.lastUsedAt, language) })}</p>
			)}
			<div className="flex flex-wrap gap-2">
				{!token.revokedAt ? (
					<Button
						variant="secondary"
						loading={revoke.isPending}
						disabled={!online || busy}
						onClick={async () => {
							if (
								await confirm({
									title: t("admin.revoke"),
									description: t("admin.revokeHint", { name: token.name }),
									tone: "danger",
								})
							)
								revoke.mutate(undefined, { onSuccess: onEnd });
						}}
					>
						{t("admin.revoke")}
					</Button>
				) : (
					<Button
						variant="ghost"
						className="text-danger-700"
						loading={remove.isPending}
						disabled={!online || busy}
						onClick={async () => {
							if (
								await confirm({
									title: t("admin.delete"),
									description: t("admin.deleteHint", { name: token.name }),
									tone: "danger",
								})
							)
								remove.mutate(undefined, { onSuccess: onEnd });
						}}
					>
						{t("admin.delete")}
					</Button>
				)}
			</div>
			<Failure {...sharedFailure([revoke, remove])} />
		</div>
	);
}

export function Tokens() {
	const t = useT();
	const [name, setName] = useState("");
	const [scope, setScope] = useState<ApiTokenCreate["scope"]>("read");
	const tokens = useQuery({ queryKey: [...queryKeys.settings, "tokens"], queryFn: admin.tokens });
	const create = useAction(() => admin.createToken({ name, scope }));
	const confirm = useConfirm();
	const secret = create.data;
	const heading = useRef<HTMLHeadingElement>(null);
	const nameInput = useRef<HTMLInputElement>(null);
	useFocusOnChange(!!secret, () => (secret ? heading.current : nameInput.current));
	return (
		<>
			<p>{t("admin.mcp")}</p>
			<div>
				<p>{t("admin.readHint")}</p>
				<p>{t("admin.writeHint")}</p>
			</div>
			{secret ? (
				<Card tinted padding="sm" className="grid grid-cols-1 gap-3">
					<h3 ref={heading} tabIndex={-1} className="font-bold">
						{t("admin.once")}
					</h3>
					<CopyField label={t("admin.token")} value={secret.token} />
					<CopyField
						label={t("admin.config")}
						value={mcpConfig(location.origin, secret.token)}
						multiline
					/>
					<Button onClick={() => create.reset()}>{t("admin.done")}</Button>
				</Card>
			) : (
				<TextLimitScope>
					<fieldset
						disabled={create.isPending}
						className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2"
					>
						<TextField
							ref={nameInput}
							label={t("admin.tokenName")}
							maxLength={80}
							lengthUnit="utf16"
							trimForLimit
							value={name}
							onValueChange={setName}
							error={name && !name.trim() && t("common.required")}
						/>
						<Select
							label={t("admin.scope")}
							value={scope}
							onValueChange={(v) => setScope(v === "write" ? "write" : "read")}
							options={[
								{ value: "read", label: t("admin.read") },
								{ value: "write", label: t("admin.write") },
							]}
						/>
					</fieldset>
					{!name.trim() && <p>{t("admin.enterName")}</p>}
					<Save
						label={t("admin.create")}
						pending={create.isPending}
						disabled={!apiTokenCreateSchema.safeParse({ name, scope }).success}
						onClick={async () => {
							if (
								scope === "write" &&
								!(await confirm({ title: t("admin.create"), description: t("admin.writeHint") }))
							)
								return;
							create.mutate(undefined, {
								onSuccess: () => {
									setName("");
									setScope("read");
								},
							});
						}}
					/>
					<Failure error={create.error} />
				</TextLimitScope>
			)}
			<Loaded query={tokens}>
				{({ items }) =>
					items.length ? (
						<div className="divide-y divide-hairline border-t border-hairline">
							{items.map((token) => (
								<TokenRow
									key={token.id}
									token={token}
									onEnd={() => {
										if (secret?.id === token.id) create.reset();
									}}
								/>
							))}
						</div>
					) : (
						<EmptyState
							titleAs="h3"
							icon={KeyRound}
							title={t("admin.noToken")}
							description={t("admin.firstToken")}
						/>
					)
				}
			</Loaded>
		</>
	);
}
function Device({ device }: { device: DeviceSession }) {
	const t = useT();
	const { language } = useLanguage();
	const online = useOnline();
	const confirm = useConfirm();
	const end = useAction(() => admin.end(device.id), device.current ? "session" : "settings");
	return (
		<article className="grid grid-cols-1 gap-2 py-3">
			<div className="flex items-start gap-3">
				<Monitor className="mt-1 size-5 shrink-0" aria-hidden="true" />
				<div>
					{device.current && <Badge tone="brand">{t("admin.thisDevice")}</Badge>}
					<p>{deviceLabel(device.userAgent) || t("admin.unknown")}</p>
					<p>{t("admin.lastSeen", { when: timestamp(device.lastSeenAt, language) })}</p>
				</div>
			</div>
			<Button
				variant="secondary"
				className="justify-self-start"
				loading={end.isPending}
				disabled={!online}
				onClick={async () => {
					const message = t("admin.endHint", {
						device: device.current
							? t("admin.thisDevice")
							: deviceLabel(device.userAgent) || t("admin.unknown"),
					});
					if (
						await confirm({
							title: t("admin.end"),
							description: device.current ? await signOutDescription(t, message) : message,
							tone: "danger",
						})
					)
						end.mutate();
				}}
			>
				{t("admin.end")}
			</Button>
			<Failure error={end.error} />
		</article>
	);
}
export function Devices() {
	const t = useT();
	const sessions = useQuery({
		queryKey: [...queryKeys.settings, "sessions"],
		queryFn: admin.sessions,
	});
	const others = useAction(admin.endOthers);
	const confirm = useConfirm();
	return (
		<Loaded query={sessions}>
			{({ items }) => (
				<>
					<div className="divide-y divide-hairline">
						{items.map((device) => (
							<Device key={device.id} device={device} />
						))}
					</div>
					{!items.some((item) => !item.current) && <p>{t("admin.noOthers")}</p>}
					<Save
						disabled={!items.some((item) => !item.current)}
						pending={others.isPending}
						label={t("admin.others")}
						onClick={async () => {
							if (
								await confirm({
									title: t("admin.others"),
									description: t("admin.othersHint"),
									tone: "danger",
								})
							)
								others.mutate();
						}}
					/>
					<Failure error={others.error} />
				</>
			)}
		</Loaded>
	);
}
export function Passphrase() {
	const t = useT();
	const session = useContext(SessionContext);
	const [current, setCurrent] = useState("");
	const [next, setNext] = useState("");
	const [again, setAgain] = useState("");
	const confirm = useConfirm();
	const change = useAction(() => admin.change({ current, next }), "settings", true);
	if (!session) return null;
	const { loginMethod, passphraseMinLength: min } = session;
	if (loginMethod === "supabase") return t("auth.setupNotNeeded");
	const problem = passphraseProblem(next, again, min);
	return (
		<TextLimitScope>
			<fieldset className="grid min-w-0 grid-cols-1 gap-4" disabled={change.isPending}>
				<TextField
					label={t("admin.current")}
					type="password"
					maxLength={2000}
					autoComplete="current-password"
					value={current}
					onValueChange={setCurrent}
					actionError={change.error}
					error={change.error && signInError(t, change.error, false)}
				/>
				<TextField
					label={t("admin.next")}
					type="password"
					maxLength={2000}
					autoComplete="new-password"
					value={next}
					onValueChange={setNext}
					hint={t("auth.newPassphraseHint", { min })}
					error={next && problem === "too_short" && t("auth.passphraseTooShort", { min })}
				/>
				<TextField
					label={t("auth.confirmPassphrase")}
					type="password"
					maxLength={2000}
					autoComplete="new-password"
					value={again}
					onValueChange={setAgain}
					error={again && problem === "mismatch" && t("auth.passphraseMismatch")}
				/>
			</fieldset>
			{(!current || !!problem) && <p>{t("admin.passwords")}</p>}
			<Save
				pending={change.isPending}
				disabled={!current || !!problem}
				label={t("admin.change")}
				onClick={async () => {
					if (await confirm({ title: t("admin.change"), description: t("admin.changeHint") }))
						change.mutate(undefined, {
							onSuccess: () => {
								setCurrent("");
								setNext("");
								setAgain("");
							},
						});
				}}
			/>
		</TextLimitScope>
	);
}

export function Calendar() {
	const t = useT();
	const online = useOnline();
	const confirm = useConfirm();
	const feed = useQuery({ queryKey: [...queryKeys.settings, "calendar"], queryFn: admin.feed });
	const create = useAction(admin.createFeed);
	const disable = useAction(admin.disableFeed);
	return (
		<Loaded query={feed}>
			{({ enabled }) => (
				<>
					<div>
						<Badge tone={enabled ? "success" : "neutral"}>
							{t(enabled ? "admin.on" : "admin.off")}
						</Badge>
					</div>
					<p>{t("admin.private")}</p>
					{create.data && (
						<Card tinted className="grid grid-cols-1 gap-3">
							<strong>{t("admin.once")}</strong>
							<CopyField label={t("admin.url")} value={create.data.url} />
							<p>{t("admin.googleCal")}</p>
							<p>{t("admin.appleCal")}</p>
							<Button onClick={() => create.reset()}>{t("admin.done")}</Button>
						</Card>
					)}
					<div className="flex flex-wrap gap-2">
						<Button
							disabled={!online || disable.isPending || feed.isFetching}
							loading={create.isPending}
							onClick={async () => {
								if (
									!enabled ||
									(await confirm({
										title: t("admin.replace"),
										description: t("admin.breakLink"),
										tone: "danger",
									}))
								)
									create.mutate();
							}}
						>
							{t(enabled ? "admin.replace" : "admin.enable")}
						</Button>
						{enabled && (
							<Button
								variant="secondary"
								loading={disable.isPending}
								disabled={!online || create.isPending}
								onClick={async () => {
									if (
										await confirm({
											title: t("admin.disable"),
											description: t("admin.breakLink"),
											tone: "danger",
										})
									)
										disable.mutate(undefined, { onSuccess: () => create.reset() });
								}}
							>
								{t("admin.disable")}
							</Button>
						)}
					</div>
					<Failure {...sharedFailure([create, disable])} />
				</>
			)}
		</Loaded>
	);
}
