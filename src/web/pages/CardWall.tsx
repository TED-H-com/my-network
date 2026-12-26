import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ChangeEvent, useRef } from "react";
import { blobUrl } from "../../shared/api.ts";
import { api } from "../api/client.ts";

export function CardWall() {
	const queryClient = useQueryClient();
	const input = useRef<HTMLInputElement>(null);
	const cards = useQuery({ queryKey: ["cards"], queryFn: () => api.listCards() });
	const upload = useMutation({
		mutationFn: (file: File) => api.createCard(file),
		onSuccess: () => queryClient.invalidateQueries({ queryKey: ["cards"] }),
	});

	const onPick = (event: ChangeEvent<HTMLInputElement>) => {
		const file = event.target.files?.[0];
		event.target.value = "";
		if (file !== undefined) upload.mutate(file);
	};

	return (
		<main className="mx-auto max-w-5xl px-4 pb-24 pt-6">
			<header className="mb-6 flex items-center justify-between gap-4">
				<h1 className="text-xl font-semibold text-brand-900">名片牆</h1>
				<button
					type="button"
					className="rounded-full bg-brand-700 px-5 py-2.5 text-sm font-medium text-white shadow-sm active:bg-brand-900 disabled:opacity-60"
					disabled={upload.isPending}
					onClick={() => input.current?.click()}
				>
					{upload.isPending ? "上傳中…" : "新增名片"}
				</button>
				<input
					ref={input}
					type="file"
					accept="image/*"
					capture="environment"
					className="hidden"
					data-testid="card-file"
					onChange={onPick}
				/>
			</header>

			{upload.isError && (
				<p role="alert" className="mb-4 rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700">
					上傳失敗：{upload.error.message}
				</p>
			)}
			{cards.isError && (
				<p role="alert" className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700">
					無法載入名片：{cards.error.message}
				</p>
			)}
			{cards.isPending && <p className="text-sm text-slate-500">載入中…</p>}
			{cards.data !== undefined && cards.data.items.length === 0 && (
				<p className="rounded-2xl border border-dashed border-slate-300 px-4 py-12 text-center text-sm text-slate-500">
					還沒有名片。按「新增名片」拍下第一張。
				</p>
			)}

			<ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
				{cards.data?.items.map((card) => {
					const front = card.images[0];
					const sha = front?.thumbSha ?? front?.originalSha;
					return (
						<li
							key={card.id}
							className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm"
						>
							{sha !== undefined && (
								<img
									src={blobUrl(sha)}
									alt="名片"
									loading="lazy"
									className="aspect-[16/10] w-full object-cover"
								/>
							)}
						</li>
					);
				})}
			</ul>
		</main>
	);
}
