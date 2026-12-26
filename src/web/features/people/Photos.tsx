import { Camera, ImagePlus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { blobUrl, type PhotoResult } from "../../../shared/api.ts";
import { joinBilingual } from "../../../shared/bilingual.ts";
import type { Face, PersonDetail } from "../../../shared/model.ts";
import { peopleApi } from "../../data/people.ts";
import { useT } from "../../i18n/index.tsx";
import { Avatar, Button, Card, IconButton, SectionHeader, useConfirm } from "../../ui/index.ts";
import { Loading, Portrait, Problem, useChange, useOnline, usePerson } from "./shared.tsx";

function Candidate({
	id,
	decide,
	disabled,
}: {
	id: string;
	decide: (answer: "assign" | "reject") => void;
	disabled: boolean;
}) {
	const t = useT();
	const person = usePerson(id);
	if (!person.data) return <Loading query={person} />;
	const name = joinBilingual(person.data.name) || person.data.nickname || t("people.unnamed");
	return (
		<div className="space-y-2">
			<div className="flex flex-wrap items-center gap-2">
				<Portrait person={person.data} />
				{t("people.match", { name })}
			</div>
			<div className="flex flex-wrap gap-2">
				<Button size="sm" disabled={disabled} onClick={() => decide("assign")}>
					{t("people.yes")}
				</Button>
				<Button size="sm" disabled={disabled} variant="secondary" onClick={() => decide("reject")}>
					{t("people.no")}
				</Button>
			</div>
		</div>
	);
}
function FaceQuestion({
	face,
	candidates,
	owner,
}: {
	face: Face;
	candidates: string[];
	owner: PersonDetail;
}) {
	const t = useT();
	const online = useOnline();
	const [rejected, set] = useState<string[]>([]);
	const mutation = useChange(({ id, answer }: { id: string; answer: "assign" | "reject" }) =>
		peopleApi.decide(face.id, id, answer),
	);
	const disabled = !online || mutation.isPending;
	const visible = candidates.filter((id) => !rejected.includes(id));
	if (
		(mutation.isSuccess && mutation.variables.answer === "assign") ||
		(!visible.length && rejected.includes(owner.id))
	)
		return null;
	return (
		<Card tinted padding="sm" className="space-y-2">
			<Avatar size={96} src={face.cropSha ? blobUrl(face.cropSha) : null} alt={t("people.face")} />
			<p>{t("nav.review")}</p>
			{visible.map((id) => (
				<Candidate
					key={id}
					id={id}
					disabled={disabled}
					decide={(answer) =>
						mutation.mutate(
							{ id, answer },
							{
								onSuccess: () => {
									if (answer === "reject") set([...rejected, id]);
								},
							},
						)
					}
				/>
			))}
			{!candidates.includes(owner.id) && (
				<Button
					size="sm"
					variant="secondary"
					disabled={disabled || !face.cropSha}
					onClick={() => mutation.mutate({ id: owner.id, answer: "assign" })}
				>
					{t("people.confirmFace", {
						name: joinBilingual(owner.name) || owner.nickname || t("people.unnamed"),
					})}
				</Button>
			)}
			<Problem error={mutation.error} />
		</Card>
	);
}

export function Photos({ person }: { person: PersonDetail }) {
	const t = useT();
	const online = useOnline();
	const confirm = useConfirm();
	const file = useRef<HTMLInputElement>(null);
	const camera = useRef<HTMLInputElement>(null);
	const [suggestions, set] = useState<PhotoResult["suggestions"]>([]);
	const upload = useChange(
		(photo: File) => peopleApi.photo(person.id, photo),
		(result) => set((old) => [...old, ...result.suggestions]),
	);
	const remove = useChange(peopleApi.deletePhoto);
	const avatar = useChange((id: string | null) => peopleApi.avatar(person.id, id));
	const disabled = !online || upload.isPending || remove.isPending || avatar.isPending;
	function send(input: HTMLInputElement) {
		const photo = input.files?.[0];
		if (photo) upload.mutate(photo);
		input.value = "";
	}
	return (
		<section id="person-photos" className="scroll-mt-20">
			<SectionHeader title={t("people.photos")} count={person.photos.length} />
			<Card padding="sm" className="space-y-3">
				<div className="flex flex-wrap gap-2">
					<input
						type="file"
						hidden
						aria-label={t("people.camera")}
						accept="image/*"
						capture="environment"
						ref={camera}
						onChange={(e) => send(e.currentTarget)}
					/>
					<input
						type="file"
						hidden
						aria-label={t("people.addPhoto")}
						accept="image/*"
						ref={file}
						onChange={(e) => send(e.currentTarget)}
					/>
					<Button
						size="sm"
						variant="secondary"
						leadingIcon={Camera}
						disabled={disabled}
						onClick={() => camera.current?.click()}
					>
						{t("people.camera")}
					</Button>
					<Button
						size="sm"
						variant="secondary"
						leadingIcon={ImagePlus}
						disabled={disabled}
						loading={upload.isPending}
						onClick={() => file.current?.click()}
					>
						{t("people.addPhoto")}
					</Button>
				</div>
				<Problem
					error={upload.error}
					retry={() => {
						if (upload.variables) upload.mutate(upload.variables);
					}}
				/>
				<Problem error={remove.error} />
				{person.photos.length > 0 && (
					<div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-3">
						{person.photos.map((photo, i) => (
							<div className="space-y-2" key={photo.id}>
								<div className="relative max-w-60">
									<a
										href={online ? blobUrl(photo.originalSha) : undefined}
										target="_blank"
										rel="noreferrer"
									>
										<img
											src={blobUrl(photo.thumbSha)}
											alt={t("people.photo", { n: i + 1 })}
											loading="lazy"
											className="aspect-square w-full rounded-xl bg-surface-muted object-contain"
										/>
									</a>
									<IconButton
										icon={Trash2}
										className="absolute right-1 bottom-1"
										variant="secondary"
										label={t("people.deletePhoto")}
										disabled={disabled}
										onClick={async () => {
											if (
												await confirm({
													title: t("people.deletePhoto"),
													description: t("people.deletePhotoPrompt"),
													tone: "danger",
												})
											)
												remove.mutate(photo.id);
										}}
									/>
								</div>
								{photo.faces
									.filter((face) => !face.personId)
									.map((face) => (
										<FaceQuestion
											key={face.id}
											face={face}
											owner={person}
											candidates={
												suggestions
													.find((s) => s.faceId === face.id)
													?.candidates.map((c) => c.personId) ?? []
											}
										/>
									))}
							</div>
						))}
					</div>
				)}
				<Problem error={avatar.error} />
				{person.faces.length > 0 && (
					<div className="flex flex-wrap gap-3 border-t border-hairline pt-3">
						{person.faces.map((face) => (
							<button
								key={face.id}
								type="button"
								className="flex min-h-11 flex-col items-center gap-1 rounded-xl p-1 text-sm text-brand-700 aria-pressed:bg-surface-tint"
								aria-pressed={person.avatarFaceId === face.id}
								disabled={disabled || !face.cropSha}
								onClick={() => avatar.mutate(face.id)}
							>
								<Avatar
									size={96}
									src={face.cropSha ? blobUrl(face.cropSha) : null}
									alt={t("people.face")}
								/>
								{t(person.avatarFaceId === face.id ? "people.avatarFaceId" : "people.choose")}
							</button>
						))}
						{person.avatarFaceId && (
							<Button
								size="sm"
								variant="ghost"
								disabled={disabled}
								onClick={() => avatar.mutate(null)}
							>
								{t("people.automatic")}
							</Button>
						)}
					</div>
				)}
			</Card>
		</section>
	);
}
