import type { LineView } from "../../../shared/line.ts";
import { lineApi } from "../../data/line.ts";
import { useT } from "../../i18n/index.tsx";
import { Button, useConfirm } from "../../ui/index.ts";
import { Failure } from "./common.tsx";
import {
	blockStyle,
	DropList,
	headingStyle,
	useLineAction,
	useLineHeading,
} from "./lineActions.tsx";
import { disconnectDrops } from "./lineForm.ts";

export function LineDisconnect({ view, reset }: { view: LineView; reset: () => void }) {
	const t = useT();
	const confirm = useConfirm();
	const disconnect = useLineAction(async (version: LineView["version"]) => {
		await lineApi.disconnect(version);
		// A settings event can unmount this block before a per-call success callback runs.
		reset();
	});
	const heading = useLineHeading(disconnect.isPending);
	async function remove() {
		const drops = disconnectDrops(view);
		if (
			await confirm({
				title: t("line.disconnectQuestion"),
				tone: "danger",
				description: (
					<>
						<DropList items={drops} menu={drops.includes("menu")} />
						<span className="mt-2 block">{t("line.keepIds")}</span>
					</>
				),
			})
		)
			disconnect.mutate(view.version);
	}
	return (
		<div className={blockStyle}>
			<h3 ref={heading} className={headingStyle} tabIndex={-1}>
				{t("line.disconnect")}
			</h3>
			<Button
				className="sm:justify-self-start"
				variant="danger"
				loading={disconnect.isPending}
				onClick={remove}
			>
				{t("line.disconnect")}
			</Button>
			<Failure error={disconnect.error} />
		</div>
	);
}
