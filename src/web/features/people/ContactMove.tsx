import { ArrowRightLeft, Undo2 } from "lucide-react";
import {
	createContext,
	type ReactNode,
	type RefObject,
	useContext,
	useMemo,
	useRef,
	useState,
} from "react";
import { joinBilingual } from "../../../shared/bilingual.ts";
import type { ContactEdit, PersonEdit } from "../../../shared/edit.ts";
import { useT } from "../../i18n/index.tsx";
import { Button, Dialog } from "../../ui/index.ts";
import { contactMove } from "./model.ts";

type Lists = Pick<PersonEdit, "contacts" | "identities">;
type Undo = { row: ContactEdit; after: Lists; restore: () => void };
const Moves = createContext<{
	choose: (row: ContactEdit) => void;
	focus: RefObject<ContactEdit | null>;
	undo: Undo | null;
} | null>(null);

function detail(row: ContactEdit) {
	return [row.label, row.value, row.valueLatin, row.extension].filter(Boolean).join(" · ");
}

export function MoveButton({ row }: { row: ContactEdit }) {
	const t = useT();
	const moves = useContext(Moves);
	if (!moves || !(row.value.trim() || row.valueLatin.trim())) return null;
	return (
		<>
			<Button
				ref={(button) => {
					if (button && moves.focus.current === row) {
						moves.focus.current = null;
						button.focus();
					}
				}}
				size="sm"
				variant="ghost"
				leadingIcon={ArrowRightLeft}
				aria-label={[t("people.moveDetail"), detail(row)].join(" · ")}
				aria-haspopup="dialog"
				onClick={() => moves.choose(row)}
			>
				{t("people.moveDetail")}
			</Button>
			{moves.undo?.row === row && (
				<Button size="sm" variant="secondary" leadingIcon={Undo2} onClick={moves.undo.restore}>
					{t("people.undoMove")}
				</Button>
			)}
		</>
	);
}

/** One picker per form. Keep the other roles memoized while the owner types. */
export function ContactMoves({
	edit,
	change,
	children,
}: {
	edit: Lists;
	change: (patch: Lists) => void;
	children: ReactNode;
}) {
	const t = useT();
	const [row, choose] = useState<ContactEdit | null>(null);
	const focus = useRef<ContactEdit | null>(null);
	const [last, remember] = useState<Undo | null>(null);
	// Never restore lists over later edits or a reloaded version.
	const undo =
		last?.after.contacts === edit.contacts && last.after.identities === edit.identities
			? last
			: null;
	const moves = useMemo(() => ({ choose, focus, undo }), [undo]);

	function move(row: ContactEdit, after: Lists) {
		const { contacts, identities } = edit;
		remember({
			row,
			after,
			restore() {
				focus.current = row;
				remember(null);
				change({ contacts, identities });
			},
		});
		focus.current = row;
		change(after);
		choose(null);
	}

	return (
		<Moves value={edit.identities.length ? moves : null}>
			{children}
			{row && (
				<Dialog
					open
					title={t("people.moveDetail")}
					description={detail(row)}
					onClose={() => choose(null)}
				>
					<p className="mb-3 text-sm">{t("people.moveHint")}</p>
					{[null, ...edit.identities].map((role, index) => {
						const result = contactMove(edit, row, role);
						if (!result) return null;
						const label = role
							? [
									t("people.role", { n: index }),
									joinBilingual(role.organization),
									joinBilingual(role.department),
									...role.titles.map(({ title }) => joinBilingual(title)),
									t(role.isCurrent ? "people.current" : "people.past"),
								]
									.filter(Boolean)
									.join(" · ")
							: t("people.contacts");
						return (
							<button
								key={role?.id ?? index}
								type="button"
								className="block min-h-11 w-full border-t border-hairline py-3 text-left wrap-anywhere hover:bg-surface-tint disabled:text-ink-secondary"
								disabled={typeof result === "string"}
								onClick={() => {
									if (typeof result !== "string") move(row, result());
								}}
							>
								{label}
								{typeof result === "string" && <span className="block text-sm">{t(result)}</span>}
							</button>
						);
					})}
				</Dialog>
			)}
		</Moves>
	);
}
