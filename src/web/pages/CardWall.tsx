import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CreditCard, Plus } from "lucide-react";
import { type ChangeEvent, useRef } from "react";
import { blobUrl } from "../../shared/api.ts";
import { usePageHeader } from "../app/PageHeader.tsx";
import { api } from "../data/client.ts";
import { useT } from "../i18n/index.tsx";
import { Button, Card, EmptyState, ErrorState, Skeleton } from "../ui/index.ts";

export function CardWall() {
	const t = useT();
	const queryClient = useQueryClient();
	const input = useRef<HTMLInputElement>(null);
	const cards = useQuery({ queryKey: ["cards"], queryFn: () => api.listCards() });
	const upload = useMutation({
		mutationFn: (file: File) => api.createCard(file),
		onSuccess: () => queryClient.invalidateQueries({ queryKey: ["cards"] }),
	});

	const triggerPick = () => {
		input.current?.click();
	};

	const onPick = (event: ChangeEvent<HTMLInputElement>) => {
		const file = event.target.files?.[0];
		event.target.value = "";
		if (file !== undefined) upload.mutate(file);
	};

	usePageHeader({
		title: t("cards.wallTitle"),
		actions: (
			<Button
				variant="primary"
				size="sm"
				leadingIcon={Plus}
				loading={upload.isPending}
				onClick={triggerPick}
			>
				{upload.isPending ? t("cards.uploading") : t("cards.addCard")}
			</Button>
		),
	});

	return (
		<div className="flex flex-col gap-5">
			<input
				ref={input}
				type="file"
				accept="image/*"
				capture="environment"
				className="hidden"
				data-testid="card-file"
				onChange={onPick}
			/>

			{upload.isError && (
				<ErrorState compact title={t("cards.uploadFailed", { message: upload.error.message })} />
			)}

			{cards.isError && (
				<ErrorState
					title={t("cards.loadFailedTitle")}
					description={t("cards.loadFailed", { message: cards.error.message })}
					onRetry={() => {
						void cards.refetch();
					}}
				/>
			)}

			{cards.isPending && (
				<div className="grid grid-cols-2 gap-3.5 sm:grid-cols-3 lg:grid-cols-4">
					<Skeleton variant="card" className="aspect-[16/10] h-auto" />
					<Skeleton variant="card" className="aspect-[16/10] h-auto" />
					<Skeleton variant="card" className="aspect-[16/10] h-auto" />
					<Skeleton variant="card" className="aspect-[16/10] h-auto" />
				</div>
			)}

			{cards.data !== undefined && cards.data.items.length === 0 && (
				<EmptyState
					icon={CreditCard}
					title={t("cards.emptyTitle")}
					description={t("cards.emptyDescription")}
					action={
						<Button
							variant="primary"
							leadingIcon={Plus}
							loading={upload.isPending}
							onClick={triggerPick}
						>
							{t("cards.addCard")}
						</Button>
					}
				/>
			)}

			{cards.data !== undefined && cards.data.items.length > 0 && (
				<ul className="m-0 grid list-none grid-cols-2 gap-3.5 p-0 sm:grid-cols-3 lg:grid-cols-4">
					{cards.data.items.map((card) => {
						const front = card.images[0];
						const sha = front?.thumbSha ?? front?.originalSha;
						return (
							<Card key={card.id} as="li" padding="none">
								{sha !== undefined ? (
									<img
										src={blobUrl(sha)}
										alt={t("cards.cardAlt")}
										loading="lazy"
										className="aspect-[16/10] w-full bg-surface-subtle object-cover"
									/>
								) : (
									<div className="flex aspect-[16/10] w-full items-center justify-center bg-surface-subtle text-ink-tertiary">
										<CreditCard aria-hidden="true" className="size-6" />
									</div>
								)}
							</Card>
						);
					})}
				</ul>
			)}
		</div>
	);
}
