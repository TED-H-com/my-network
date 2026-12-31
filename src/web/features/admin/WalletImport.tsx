import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import type {
	WalletDecision,
	WalletPreview,
	WalletRow,
	WalletStatus,
} from "../../../shared/wallet.ts";
import { importRunning, missingPreview, wallet } from "../../data/wallet.ts";
import { joinSentences, useT } from "../../i18n/index.tsx";
import { Button, useConfirm } from "../../ui/index.ts";
import { Failure, useResultHeading } from "./common.tsx";
import { WalletOptions } from "./WalletOptions.tsx";
import { WalletResults } from "./WalletResults.tsx";
import { WalletReview } from "./WalletReview.tsx";
import { decide, defaults, type Options, step, walletQuery } from "./wallet.ts";

function optionsOf({ categories, useCreationDate, longNotes }: WalletPreview) {
	return { categories, useCreationDate, longNotes };
}
export function WalletImport() {
	const [attempt, setAttempt] = useState(0);
	return (
		<ImportSession retrying={attempt > 0} key={attempt} retry={() => setAttempt(attempt + 1)} />
	);
}
function ImportSession({ retry, retrying }: { retrying: boolean; retry: () => void }) {
	const t = useT();
	const confirm = useConfirm();
	const [preview, setPreview] = useState<WalletPreview | null>();
	const [onlyUndecided, setOnlyUndecided] = useState(false);
	const [retryRun, setRetryRun] = useState<number>();
	const [status, setStatus] = useState<WalletStatus>();
	// The report the owner left to look at the rows. Any newer status closes the rows again.
	const [reviewed, setReviewed] = useState<WalletStatus>();
	// The first row of the rows read last. Focus goes there.
	const [landing, setLanding] = useState<WalletRow>();
	const [file, setFile] = useState<File>();
	const [source, setSource] = useState<File>();
	const [options, setOptions] = useState<Options>(defaults);
	const [choices, setChoices] = useState(new Map<number, WalletDecision>());
	const [rest, setRest] = useState<"suggested" | "skip">("suggested");
	const [gone, setGone] = useState(false);
	const [failure, setFailure] = useState<{ error: Error; passive: boolean }>();
	const error = failure?.error ?? null;
	const [busy, setBusy] = useState(false);
	const [percent, setPercent] = useState<number>();
	const upload = useRef<AbortController | null>(null);
	const view =
		preview === undefined
			? "loading"
			: preview === null
				? "file"
				: status === reviewed
					? "review"
					: step(status?.state);
	const heading = useResultHeading(view === "review" ? preview?.token : view);
	// What belonged to a preview goes with it.
	const forget = useCallback(() => {
		setStatus(undefined);
		setReviewed(undefined);
		setLanding(undefined);
		setRetryRun(undefined);
		setOnlyUndecided(false);
		setChoices(new Map());
		setRest("suggested");
	}, []);
	const missing = useCallback(() => {
		setPreview(null);
		forget();
		setFailure(undefined);
		setGone(true);
	}, [forget]);
	const fail = useCallback(
		(err: Error, passive = true) => {
			if (missingPreview(err)) missing();
			else setFailure({ error: err, passive });
		},
		[missing],
	);

	useEffect(() => {
		const controller = new AbortController();
		const { signal } = controller;
		async function attach() {
			const current = await wallet.current(signal);
			const state = current ? await wallet.status(current, signal) : undefined;
			if (current) setOptions(optionsOf(current));
			setPreview(current);
			setStatus(state);
		}
		void attach().catch((err) => {
			if (!signal.aborted) fail(err, !retrying);
		});
		return () => {
			controller.abort();
			upload.current?.abort();
		};
	}, [fail, retrying]);

	useEffect(() => {
		if (view !== "progress" || !preview || busy) return;
		const file = preview;
		const controller = new AbortController();
		const { signal } = controller;
		let timer = window.setTimeout(poll, 1000);
		// Leaving the progress view ends the polling: the cleanup clears the next timer.
		function poll() {
			void wallet.status(file, signal).then(
				(next) => {
					if (signal.aborted) return;
					setFailure(undefined);
					setStatus(next);
					timer = window.setTimeout(poll, 1000);
				},
				(err) => {
					if (signal.aborted) return;
					fail(err);
					timer = window.setTimeout(poll, 1000);
				},
			);
		}
		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	}, [preview, view, busy, fail]);

	function latest(next: WalletStatus) {
		if (next.run !== status?.run) {
			setReviewed(undefined);
			setLanding(undefined);
			setRetryRun(undefined);
			setChoices(new Map());
		}
		setStatus(next);
	}
	async function run(action: () => Promise<void>) {
		setBusy(true);
		setFailure(undefined);
		try {
			await action();
		} catch (err) {
			if (err instanceof Error && err.name !== "AbortError") {
				fail(err, false);
				// An import started in another tab or on another device owns this preview. Show it.
				if (preview && importRunning(err))
					await wallet.status(preview).then(latest, (error) => fail(error));
			}
		} finally {
			setBusy(false);
		}
	}
	function clear(title: string) {
		return (
			!choices.size || confirm({ title, description: t("wallet.clear", { count: choices.size }) })
		);
	}
	async function stage(query: string) {
		if (!file || !(await clear(t("wallet.again")))) return;
		const controller = new AbortController();
		upload.current = controller;
		setPercent(0);
		await run(async () => {
			const next = await wallet.upload(
				{ file, signal: controller.signal, progress: setPercent },
				query,
			);
			setOptions(optionsOf(next));
			setPreview(next);
			setSource(file);
			setGone(false);
			forget();
		});
		setPercent(undefined);
		upload.current = null;
	}
	async function remove() {
		if (!preview || !(await clear(t("wallet.discard")))) return;
		await run(async () => {
			await wallet.remove(preview);
			setPreview(null);
			setOptions(defaults);
			setFile(undefined);
			forget();
		});
	}
	function read(cursor: string, append: boolean, filtered = false, retry?: number) {
		if (!preview) return;
		void run(async () => {
			const page = await wallet.rows(preview, cursor, filtered, retry);
			if (retryRun !== retry) setChoices(new Map());
			setRetryRun(retry);
			if (retry !== undefined) setRest("skip");
			setOnlyUndecided(filtered);
			setPreview({
				...preview,
				...page,
				rows: append ? [...preview.rows, ...page.rows] : page.rows,
			});
			setLanding(page.rows[0]);
			setReviewed(status);
		});
	}
	async function review(position: number, unsaved = false) {
		if (unsaved !== (retryRun !== undefined) && !(await clear(t("wallet.review")))) return;
		read(String(position - 1), false, false, unsaved ? status?.run : undefined);
	}
	// The report is read again, never shown from memory: another import may have run since.
	function report() {
		if (!preview) return;
		void run(async () => latest(await wallet.status(preview)));
	}
	async function start() {
		if (!preview) return;
		const description = joinSentences(
			retryRun !== undefined
				? t("wallet.retryConfirm", { choices: choices.size })
				: t("wallet.confirm", { count: preview.summary.new, choices: choices.size }),
			t(rest === "skip" ? "wallet.leave" : "wallet.follow"),
			t("wallet.excluded"),
		);
		if (await confirm({ title: t("wallet.start"), description }))
			await run(async () => {
				const review = retryRun === undefined ? { expectedRun: status?.run ?? 0 } : { retryRun };
				latest(await wallet.start(preview, rest, [...choices.values()], review));
			});
	}
	const stale =
		!!preview && (file !== source || walletQuery(options).query !== walletQuery(preview).query);
	const title =
		view === "progress"
			? t("wallet.progress")
			: view === "results" && status
				? status.state === "cancelled"
					? t("wallet.cancelled", { processed: status.processed, total: status.total })
					: t("admin.report")
				: view === "review"
					? t("wallet.review")
					: t("wallet.file");
	const stepHeading = (
		<h3 tabIndex={-1} className="scroll-mt-20 text-lg font-semibold text-ink-primary" ref={heading}>
			{title}
		</h3>
	);
	return (
		<>
			<Link className="justify-self-start text-brand-700 underline" href="/export">
				{t("nav.export")}
			</Link>
			{view === "loading" && !error && <p>{t("common.loading")}</p>}
			{view === "file" && stepHeading}
			{gone && <p role="status">{t("wallet.missing")}</p>}
			{(view === "file" || view === "review") && (
				<WalletOptions
					options={options}
					change={setOptions}
					file={file}
					pick={setFile}
					again={!!preview}
					longCount={
						preview && (preview.requiresNoteChoice || preview.longNotes !== null)
							? preview.summary.longNotes
							: undefined
					}
					busy={busy}
					percent={percent}
					cancel={() => upload.current?.abort()}
					preview={stage}
				/>
			)}
			<Failure actionError={failure?.passive ? null : error} error={error} />
			{view === "loading" && error && <Button onClick={retry}>{t("common.retry")}</Button>}
			{preview && stepHeading}
			{preview && view === "review" && (
				<WalletReview
					key={preview.token}
					preview={preview}
					stale={stale}
					noteChoice={preview.requiresNoteChoice && options.longNotes === null}
					busy={busy}
					read={(cursor, append, filtered) => read(cursor, append, filtered, retryRun)}
					unsaved={retryRun !== undefined}
					onlyUndecided={onlyUndecided}
					landing={landing}
					missing={missing}
					choices={choices}
					choose={(position, value) => {
						const next = new Map(choices);
						const decision = decide(position, value);
						if (decision) next.set(position, decision);
						else next.delete(position);
						setChoices(next);
					}}
					rest={rest}
					changeRest={setRest}
					start={start}
					discard={remove}
					report={step(status?.state) === "results" ? report : undefined}
				/>
			)}
			{preview && status && view === "progress" && (
				<>
					<progress
						className="w-full"
						aria-label={title}
						max={status.total}
						value={status.processed}
					/>
					<p aria-live="polite">
						{t("wallet.processed", { processed: status.processed, total: status.total })}
					</p>
					<p>{t("wallet.closing")}</p>
					{status.state === "cancelling" && <p>{t("wallet.stopping")}</p>}
					<Button
						disabled={busy || status.state === "cancelling"}
						onClick={() => run(async () => setStatus(await wallet.stop(preview)))}
					>
						{t("wallet.stop")}
					</Button>
				</>
			)}
			{preview && status && view === "results" && (
				<WalletResults
					status={status}
					busy={busy}
					review={review}
					page={(cursor) =>
						run(async () => latest(await wallet.failures(preview, status.run, cursor)))
					}
					finish={remove}
				/>
			)}
		</>
	);
}
