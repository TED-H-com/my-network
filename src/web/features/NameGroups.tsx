import { type ReactNode, useEffect, useId, useState } from "react";
import { type NameGroup, nameGroupKey, type PersonList } from "../../shared/api.ts";
import { useT } from "../i18n/index.tsx";
import { Button, Dialog } from "../ui/index.ts";

export function useGroupJump(initial?: string) {
	const t = useT();
	const [from, setFrom] = useState(initial);
	const [target, setTarget] = useState<string>();
	const restart = from && (
		<Button
			variant="secondary"
			size="sm"
			onClick={() => {
				setTarget("start");
				setFrom(undefined);
			}}
		>
			{t("people.showStart")}
		</Button>
	);
	return { from, setFrom, target, setTarget, restart };
}

type Props<T> = {
	items: T[];
	groups: PersonList["groups"];
	jump: ReturnType<typeof useGroupJump>;
	level: "h2" | "h3";
	children: (items: T[]) => ReactNode;
};

export function NameGroups<T extends { group?: NameGroup | undefined }>({
	items,
	groups,
	jump,
	level: Heading,
	children,
}: Props<T>) {
	const t = useT();
	const id = useId();
	const [open, setOpen] = useState(false);
	const { target, setTarget, setFrom } = jump;
	const key = target === "start" ? groups?.[0]?.key : target;
	useEffect(() => {
		if (!key) return;
		const heading = document.getElementById(`${id}-${key}`);
		if (heading) {
			heading.focus({ preventScroll: true });
			heading.scrollIntoView({ block: "start" });
			setTarget(undefined);
		}
	}, [id, key, setTarget]);

	if (!groups?.length) return children(items);
	const loaded = new Map<string, T[]>();
	for (const item of items) {
		if (!item.group) continue;
		const groupKey = nameGroupKey(item.group);
		const members = loaded.get(groupKey) ?? [];
		members.push(item);
		loaded.set(groupKey, members);
	}

	function label(group: NameGroup) {
		switch (group.kind) {
			case "strokes":
				return t("people.strokes", { count: group.count });
			case "letter":
				return group.letter;
			case "other":
				return t("people.otherGroup");
		}
	}
	const links = groups.map(({ group, key, count }) => (
		<a
			key={key}
			href={`#${id}-${key}`}
			className="flex min-h-11 min-w-11 items-center justify-center rounded-lg px-1 text-center text-sm font-medium text-brand-700 hover:bg-surface-tint"
			aria-label={`${label(group)} (${count})`}
			onClick={(event) => {
				event.preventDefault();
				setOpen(false);
				setTarget(key);
				if (!loaded.has(key)) setFrom(key);
			}}
		>
			{label(group)}
		</a>
	));
	return (
		<div className="grid min-w-0 items-start gap-2 md:grid-cols-[minmax(0,1fr)_4.5rem]">
			<nav
				aria-label={t("people.jump")}
				className="sticky top-20 hidden max-h-[65dvh] overflow-y-auto rounded-xl bg-surface-subtle p-1 md:col-start-2 md:row-start-1 md:block"
			>
				<div className="text-center text-sm font-semibold text-ink-secondary">
					{t("people.jump")}
				</div>
				{links}
			</nav>
			<Button
				className="justify-self-start md:hidden"
				variant="secondary"
				size="sm"
				aria-haspopup="dialog"
				onClick={() => setOpen(true)}
			>
				{t("people.jump")}
			</Button>
			<Dialog open={open} onClose={() => setOpen(false)} title={t("people.jump")}>
				<div className="grid grid-cols-3 gap-1">{links}</div>
			</Dialog>
			<div className="min-w-0 space-y-3 md:col-start-1 md:row-start-1">
				{groups.map(({ key, group }) => {
					const members = loaded.get(key);
					return (
						members && (
							<div key={key}>
								<Heading
									id={`${id}-${key}`}
									tabIndex={-1}
									className="mb-1 scroll-mt-20 rounded-lg bg-surface-subtle px-3 py-2 text-sm font-semibold text-ink-secondary"
								>
									{label(group)}
								</Heading>
								{children(members)}
							</div>
						)
					);
				})}
			</div>
		</div>
	);
}
