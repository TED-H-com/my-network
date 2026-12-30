import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import {
	type GoogleOptions,
	type GoogleStatus,
	googleOptionsInputSchema,
	googleOptionsSchema,
	googleOptionValuesSchema,
} from "../../../shared/google.ts";
import { jsonBody, request, requestNoContent } from "../../data/client.ts";
import { googleMessages } from "../../data/errors.ts";
import { queryKeys } from "../../data/keys.ts";
import { peopleApi } from "../../data/people.ts";
import { useLanguage, useT } from "../../i18n/index.tsx";
import { Button, Checkbox, useConfirm } from "../../ui/index.ts";
import { sharedFailure } from "../../ui/recoveryFocus.tsx";
import { Failure, Loaded, useAction, useOnline } from "./common.tsx";
import { SettingButtons, useSettingEditor } from "./SettingEditor.tsx";

const post = { method: "POST" };

function useGoogleOptions(options: GoogleOptions) {
	return useSettingEditor({
		section: "options",
		snapshot: options,
		fields: options,
		reason: "google_options_changed",
		schema: googleOptionValuesSchema,
		refresh: "settings",
		send: (input: z.infer<typeof googleOptionsInputSchema>) =>
			request(
				"/api/google/options",
				googleOptionsSchema,
				jsonBody("PUT", googleOptionsInputSchema.parse(input)),
			),
	});
}

type OptionsEditor = ReturnType<typeof useGoogleOptions>;

function TagSelection({
	savedTagIds,
	save,
}: {
	savedTagIds: GoogleOptions["tagIds"];
	save: OptionsEditor;
}) {
	const { language } = useLanguage();
	const t = useT();
	const ids = save.value.tagIds;
	const tags = useQuery({
		queryKey: queryKeys.tags,
		queryFn: peopleApi.tags,
		enabled: ids !== null || savedTagIds !== null,
	});
	const selection =
		savedTagIds
			?.map((id) => tags.data?.items.find((tag) => tag.id === id)?.name ?? id)
			.join(language === "en" ? ", " : "、") ?? t("admin.googleEveryone");
	return (
		<>
			<Checkbox
				label={t("admin.googleEveryone")}
				description={save.hint("tagIds", selection)}
				checked={ids === null}
				onCheckedChange={(all) => save.change({ tagIds: all ? null : [] })}
			/>
			{ids && (
				<>
					<p>{t("admin.googleTagHelp")}</p>
					<Loaded query={tags}>
						{({ items }) => (
							<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
								{items.map((tag) => (
									<Checkbox
										key={tag.id}
										label={tag.name}
										checked={ids.includes(tag.id)}
										onCheckedChange={(checked) =>
											save.change({
												tagIds: checked ? [...ids, tag.id] : ids.filter((id) => id !== tag.id),
											})
										}
									/>
								))}
							</div>
						)}
					</Loaded>
				</>
			)}
		</>
	);
}

function SyncActions({ state, save }: { state: GoogleStatus; save: OptionsEditor }) {
	const t = useT();
	const online = useOnline();
	const confirm = useConfirm();
	const send = useAction(() =>
		request(
			`/api/google/send${state.pending ? "?retry=confirmed" : ""}`,
			z.object({ id: z.string() }),
			post,
		),
	);
	const receive = useAction(() =>
		request("/api/google/receive", z.object({ id: z.string() }), post),
	);
	const cancel = useAction(() => requestNoContent("/api/google/cancel", post));
	const disabled = !online || save.dirty || save.refused || save.isPending;
	return (
		<>
			<Failure {...sharedFailure([save, send, receive, cancel])} messages={googleMessages} />
			{state.active ? (
				<Button
					variant="secondary"
					disabled={!online}
					loading={cancel.isPending}
					onClick={() => cancel.mutate()}
				>
					{t("admin.googleCancel")}
				</Button>
			) : (
				<>
					<Button
						variant="secondary"
						disabled={disabled || send.isPending}
						loading={receive.isPending}
						onClick={() => receive.mutate()}
					>
						{t("admin.googleReceive")}
					</Button>
					{state.pending > 0 && (
						<p role="alert">{t("admin.googlePending", { count: state.pending })}</p>
					)}
					<Button
						disabled={disabled || receive.isPending}
						loading={send.isPending}
						onClick={async () => {
							if (
								!state.pending ||
								(await confirm({
									title: t("admin.googleSend"),
									description: t("admin.googlePending", { count: state.pending }),
								}))
							)
								send.mutate();
						}}
					>
						{t("admin.googleSend")}
					</Button>
				</>
			)}
		</>
	);
}

export function Selection({ state }: { state: GoogleStatus }) {
	const t = useT();
	const save = useGoogleOptions(state.options);
	const options = save.value;
	return (
		<>
			<fieldset disabled={state.active || save.isPending} className="grid min-w-0 gap-3">
				<legend className="mb-2 font-semibold">{t("admin.googleSelect")}</legend>
				{save.notice}
				<TagSelection savedTagIds={state.options.tagIds} save={save} />
				<Checkbox
					label={t("admin.googleDaily")}
					description={save.hint("daily", t(state.options.daily ? "admin.on" : "admin.off"))}
					checked={options.daily}
					onCheckedChange={(daily) => save.change({ daily })}
				/>
				{(save.dirty || save.refused) && (
					<SettingButtons
						editor={save}
						disabled={options.tagIds?.length === 0}
						onSave={() => save.submit({ ...options, base: state.options })}
					/>
				)}
			</fieldset>
			<SyncActions state={state} save={save} />
		</>
	);
}
