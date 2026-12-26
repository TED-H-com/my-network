import { useQuery } from "@tanstack/react-query";
import { Contact } from "lucide-react";
import { useLocation } from "wouter";
import { usePageHeader } from "../../app/PageHeader.tsx";
import { queryKeys } from "../../data/keys.ts";
import { peopleApi } from "../../data/people.ts";
import { useT } from "../../i18n/index.tsx";
import { Badge, BilingualText, Button, Card, EmptyState } from "../../ui/index.ts";
import { DigitalCard } from "./DigitalCard.tsx";
import { Loading, Name, Portrait } from "./shared.tsx";

export default function MyCards() {
	const t = useT();
	usePageHeader({ title: t("nav.me") });
	const [, go] = useLocation();
	const profile = useQuery({ queryKey: queryKeys.self, queryFn: peopleApi.self });
	const cards = useQuery({ queryKey: [...queryKeys.self, "cards"], queryFn: peopleApi.selfCards });
	if (!profile.data) return <Loading query={profile} />;
	if (!cards.data) return <Loading query={cards} />;
	const me = profile.data.person;
	if (!me)
		return (
			<EmptyState
				icon={Contact}
				title={t("people.noProfile")}
				description={t("people.meHelp")}
				action={
					<div className="flex flex-wrap justify-center gap-2">
						<Button onClick={() => go("/people/new?self=1")}>{t("people.createMe")}</Button>
						<Button variant="secondary" onClick={() => go("/capture")}>
							{t("people.fromCard")}
						</Button>
					</div>
				}
			/>
		);
	const edit = (
		<Button variant="secondary" onClick={() => go(`/people/${me.id}/edit`)}>
			{t("people.editMe")}
		</Button>
	);
	const roles = cards.data.person?.id === me.id ? cards.data.person.roles : [];
	return (
		<div className="space-y-5 [overflow-wrap:anywhere]">
			<div className="flex flex-wrap items-center gap-3">
				<Portrait person={me} size={56} />
				<div className="min-w-0 flex-1">
					<Name person={me} large />
				</div>
				{roles.length > 0 && edit}
			</div>
			{roles.length === 0 ? (
				<EmptyState title={t("people.noRoles")} action={edit} />
			) : (
				<div className="grid gap-4 md:grid-cols-2">
					{roles.map((role) => (
						<Card key={role.identityId} className="space-y-3">
							<div className="flex flex-wrap items-center gap-2">
								<BilingualText inline value={role.organization} />
								{!role.isCurrent && <Badge>{t("people.past")}</Badge>}
							</div>
							<img
								key={me.updatedAt}
								src={role.svgUrl}
								alt={t("people.preview")}
								loading="lazy"
								className="aspect-[5/3] w-full rounded-xl border border-hairline object-contain"
							/>
							<DigitalCard id={me.id} role={role.identityId} updatedAt={me.updatedAt} />
						</Card>
					))}
				</div>
			)}
		</div>
	);
}
