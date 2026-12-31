/** Public names only. Never expose a job's payload, key or error in a refusal. */
export const restoreWork = {
	card_prepare: "Card preparation",
	card_candidates: "Card match check",
	card_read: "Card reading",
	card_compare: "Reading comparison",
	card_research: "Contact research",
	tags_suggest: "Tag suggestions",
	faces_backfill: "Face detection",
	face_calibrate: "Face calibration",
	people_duplicates: "Duplicate scan",
	line_picture: "LINE photo import",
	google_import: "Google Contacts import",
	google_receive: "Receiving Google contacts",
	google_send: "Sending Google contacts",
	google_daily: "Daily Google Contacts sync",
	wallet: "名片快手 import",
	scheduled: "Scheduled backup",
	sweep: "Picture cleanup",
	reconcile: "Card queue check",
	expiry: "Temporary reading cleanup",
	prune: "Finished job cleanup",
	capture: "Card upload",
	restore: "Backup restore",
	other: "Background work",
};

export type RestoreWork = keyof typeof restoreWork;

export function workName(kind: unknown): RestoreWork {
	const key = typeof kind === "string" ? kind.replace(".", "_") : "";
	return Object.hasOwn(restoreWork, key) ? (key as RestoreWork) : "other";
}

export function canCancelWork(key: RestoreWork) {
	return [
		"face_calibrate",
		"people_duplicates",
		"google_import",
		"google_receive",
		"google_send",
		"wallet",
	].includes(key);
}
