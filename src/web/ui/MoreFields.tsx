import { ChevronDown } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useT } from "../i18n/index.tsx";
import { Button } from "./Button.tsx";

/** Never collapse populated or uncertain fields, even after a live update. */
export function MoreFields({ filled, children }: { filled: boolean; children: ReactNode }) {
	const t = useT();
	const [expanded, setExpanded] = useState(filled);
	return (
		<div className="grid min-w-0 gap-2">
			{!filled && (
				<Button
					className="justify-self-start"
					size="sm"
					variant="ghost"
					leadingIcon={ChevronDown}
					aria-expanded={expanded}
					onClick={() => setExpanded(!expanded)}
				>
					{t("cards.moreFields")}
				</Button>
			)}
			{(filled || expanded) && children}
		</div>
	);
}
