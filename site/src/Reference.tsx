import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { Button } from "../../src/web/ui/Button.tsx";
import { copy as c, formats, privacy, repo, type Translate, tools } from "./copy.ts";
import type { selectBench } from "./data/bench-selection.ts";
import type { Locale } from "./Screens.tsx";

declare const __BENCH__: ReturnType<typeof selectBench>;
const mcp = `{
  "mcpServers": {
    "my-network": {
      "type": "http",
      "url": "http://127.0.0.1:8787/api/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}`;

function Snippet({ text, title, t }: { text: string; title: string; t: Translate }) {
	const [status, setStatus] = useState<"copy" | "copied" | "failed">("copy");
	async function copy() {
		try {
			await navigator.clipboard.writeText(text);
			setStatus("copied");
		} catch {
			setStatus("failed");
		}
	}
	return (
		<div className="snippet">
			<div className="flex flex-wrap items-center justify-between gap-1">
				<h3>{title}</h3>
				<Button
					variant="secondary"
					size="sm"
					leadingIcon={status === "copied" ? Check : Copy}
					onClick={copy}
				>
					{t(status === "copied" ? c.copied : c.copy)}
				</Button>
			</div>
			{status === "failed" && <p role="alert">{t(c.failed)}</p>}
			<pre>
				<code>{text}</code>
			</pre>
		</div>
	);
}

function Performance({ t }: Locale) {
	return (
		<section className="wash" id="performance">
			<div className="wrap">
				<h2>{t(c.performance)}</h2>
				<p className="intro">{t(c.environment)}</p>
				<ul className="notes">
					{c.notes.map((note) => (
						<li key={note.en}>{t(note)}</li>
					))}
				</ul>
				{__BENCH__.map((group) => (
					<table key={group.title.en}>
						<caption>{t(group.title)}</caption>
						<thead>
							<tr>
								<th scope="col">{t(group.compare ? c.median : c.measurement)}</th>
								{group.compare ? (
									<>
										<th scope="col">SQLite</th>
										<th scope="col">Postgres</th>
									</>
								) : (
									<th colSpan={2} scope="col">
										{t(c.median)}
									</th>
								)}
							</tr>
						</thead>
						<tbody>
							{group.rows.map(({ label, detail, cells }) => (
								<tr key={label.en}>
									<th scope="row">
										{t(label)}
										{detail && <code>{detail}</code>}
									</th>
									{cells.map((value, i) => {
										const dialect = i === 0 ? "SQLite" : "Postgres";
										return (
											<td key={dialect} colSpan={cells.length === 1 ? 2 : 1}>
												{!group.compare && cells.length === 2 && <small>{dialect}</small>}
												{value}
											</td>
										);
									})}
								</tr>
							))}
						</tbody>
					</table>
				))}
				<p className="mt-5 text-sm text-ink-secondary">{t(c.benchNote)}</p>
			</div>
		</section>
	);
}

export function Reference(props: Locale) {
	const { t } = props;
	return (
		<>
			<section id="privacy" className="wash">
				<div className="wrap">
					<h2>{t(c.privacy)}</h2>
					<div className="facts">
						{privacy.map(([title, body]) => (
							<article key={title.en}>
								<h3>{t(title)}</h3>
								<p>{t(body)}</p>
							</article>
						))}
					</div>
				</div>
			</section>
			<section id="exports">
				<div className="wrap">
					<h2>{t(c.exports)}</h2>
					<p className="intro">{t(c.roundTrip)}</p>
					<p className="mt-2 mb-5 text-ink-secondary">
						{t(c.optionalInputs)}{" "}
						<a className="text-brand-700 underline" href={`${repo}/blob/main/${t(c.inputsPath)}`}>
							{t(c.inputsReference)}
						</a>
					</p>
					<dl className="formats">
						{formats.map(([title, content, use]) => (
							<div key={title.en}>
								<dt>{t(title)}</dt>
								<dd>{t(content)}</dd>
								<dd>{t(use)}</dd>
							</div>
						))}
					</dl>
					<div className="api">
						<div>
							<h3>REST API &amp; MCP</h3>
							<p className="mt-2 mb-5 text-ink-secondary">
								{t(c.api)}{" "}
								<a
									className="text-brand-700 underline"
									href={`${repo}/blob/main/docs/${t(c.apiFile)}`}
								>
									{t(c.apiReference)}
								</a>
								{" · "}
								<a className="text-brand-700 underline" href={`${repo}/blob/main/${t(c.mcpPath)}`}>
									{t(c.mcpReference)}
								</a>
							</p>
							<Snippet title="MCP · HTTP" text={mcp} t={t} />
						</div>
						<dl>
							{tools.map(([name, scope, meaning]) => (
								<div key={name}>
									<dt>
										<code>{name}</code> <span>{t(c[scope])}</span>
									</dt>
									<dd>{t(meaning)}</dd>
								</div>
							))}
						</dl>
					</div>
				</div>
			</section>
			<Performance {...props} />
			<section id="install">
				<div className="wrap">
					<h2>{t(c.install)}</h2>
					<p className="intro">{t(c.needs)}</p>
					<p className="mb-5">
						{t(c.existingData)}{" "}
						<a className="text-brand-700 underline" href={`${repo}/blob/main/${t(c.upgradePath)}`}>
							{t(c.upgrade)}
						</a>
					</p>
					<div className="grid gap-4">
						{c.commands.map((cmd, i) => (
							<Snippet
								key={cmd.en}
								title={`${i + 1}. ${t(c.steps[i] ?? c.install)}`}
								text={t(cmd)}
								t={t}
							/>
						))}
					</div>
					<ul className="notes">
						{c.setupTips.map((tip) => (
							<li key={tip.en}>{t(tip)}</li>
						))}
					</ul>
					<p className="mt-5 text-ink-secondary">
						{t(c.installer)}{" "}
						<a className="text-brand-700 underline" href={`${repo}/blob/main/${t(c.cliPath)}`}>
							{t(c.cli)}
						</a>
					</p>
				</div>
			</section>
			<section id="limits" className="wash">
				<div className="wrap">
					<h2>{t(c.limits)}</h2>
					<ul className="notes">
						{c.limitations.map((item) => (
							<li key={item.en}>{t(item)}</li>
						))}
					</ul>
				</div>
			</section>
		</>
	);
}
