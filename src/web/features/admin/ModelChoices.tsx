import { Check } from "lucide-react";
import { useState } from "react";
import { useT } from "../../i18n/index.tsx";
import { EmptyState, ListRow, SearchInput } from "../../ui/index.ts";
import { filterModels } from "./logic.ts";

interface Selection {
	current: string;
	onSelect?: ((id: string) => void) | undefined;
}

export function ModelChoices({
	items,
	label,
	current,
	onSelect,
}: Selection & {
	items: { id: string; note?: string }[];
	label: string;
}) {
	return (
		<ul
			aria-label={label}
			className="max-h-80 divide-y divide-hairline overflow-y-auto rounded-xl border border-hairline"
		>
			{items.map(({ id, note }) => (
				<li
					key={id}
					aria-current={current === id ? "true" : undefined}
					className={current === id ? "bg-surface-tint" : ""}
				>
					<ListRow
						title={<span className="whitespace-normal text-sm">{id}</span>}
						subtitle={note && <span className="whitespace-normal">{note}</span>}
						trailing={
							current === id && <Check aria-hidden="true" className="size-4 text-brand-700" />
						}
						onClick={onSelect && (() => onSelect(id))}
					/>
				</li>
			))}
		</ul>
	);
}

export function AvailableModels({ models, ...selection }: Selection & { models: string[] }) {
	const t = useT();
	const [search, setSearch] = useState("");
	const matches = filterModels(models, search);
	if (!models.length) return <EmptyState titleAs="h3" title={t("admin.noModels")} />;
	return (
		<div className="grid min-w-0 grid-cols-1 gap-2">
			{models.length > 1 && (
				<SearchInput
					placeholder={t("admin.searchModels")}
					value={search}
					onValueChange={setSearch}
				/>
			)}
			{matches.length ? (
				<ModelChoices
					label={t("admin.availableModels")}
					items={matches.map((id) => ({ id }))}
					{...selection}
				/>
			) : (
				<EmptyState titleAs="h3" title={t("admin.noModelMatches")} description={t("admin.again")} />
			)}
		</div>
	);
}
