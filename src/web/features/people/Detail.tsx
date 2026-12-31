import { useId, useRef, useState } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { blobUrl } from "../../../shared/api.ts";
import type { Contact, Identity, PersonCard, PersonDetail } from "../../../shared/model.ts";
import { isTaxId } from "../../../shared/tax-id.ts";
import { PHONE_KINDS } from "../../../shared/vocab.ts";
import { formatDate, useLanguage, useT } from "../../i18n/index.tsx";
import {
	Badge,
	BilingualText,
	Button,
	Card,
	EmptyState,
	Menu,
	SectionHeader,
	useToast,
} from "../../ui/index.ts";
import { StoppedGoogleContact } from "../admin/SendAgain.tsx";
import { useNumberDisplay } from "../phone.ts";
import { Actions, RedirectedPerson } from "./Actions.tsx";
import { DigitalCard, ShareFromCard } from "./DigitalCard.tsx";
import { MergeRole, RoleMergeNotice } from "./MergeRole.tsx";
import { contactActions, earliest } from "./model.ts";
import { NamePartsNotice } from "./NameParts.tsx";
import { Photos } from "./Photos.tsx";
import {
	Loading,
	Name,
	Portrait,
	Problem,
	useOnline,
	usePeopleSettings,
	usePerson,
} from "./shared.tsx";
import { Tags } from "./Tags.tsx";

function CardWall({ cards }: { cards: PersonCard[] }) {
	const t = useT();
	const { language } = useLanguage();
	return (
		<div className="grid gap-4 divide-y divide-hairline">
			{cards.map((card, i) => {
				const label = t("people.card", { n: i + 1 });
				return (
					<Link
						key={card.id}
						to={`/cards/${card.id}`}
						className="space-y-1 pb-3 text-sm text-brand-700"
					>
						<div className="grid grid-cols-2 gap-3">
							{card.images.length > 1 && <span className="sr-only">{label}</span>}
							{card.images.length
								? card.images.map((image) => (
										<img
											key={image.id}
											loading="lazy"
											alt={card.images.length > 1 ? t(`people.cardSide.${image.side}`) : label}
											src={blobUrl(image.thumbSha ?? image.displaySha)}
											className="aspect-[5/3] w-full rounded-lg border border-hairline bg-surface-subtle object-contain"
										/>
									))
								: label}
						</div>
						{card.receivedDate && <p>{formatDate(card.receivedDate, language)}</p>}
						{card.occasion && <p>{card.occasion}</p>}
						{card.note && <p className="whitespace-pre-wrap text-ink-secondary">{card.note}</p>}
					</Link>
				);
			})}
		</div>
	);
}

const actionStyle =
	"inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg px-2 text-sm font-medium text-brand-700 hover:underline";

function ContactRow({
	contact,
	value,
	display,
}: {
	contact: Contact;
	value: string;
	display: string;
}) {
	const t = useT();
	const toast = useToast();
	const id = useId();
	const text = useRef<HTMLSpanElement>(null);
	const [manual, setManual] = useState(false);
	const actions = contactActions(contact, value);
	async function copy() {
		try {
			await navigator.clipboard.writeText(value);
			toast.success((translate) => translate("admin.copied"));
		} catch {
			// Select the same printed value Copy would write, even in local display mode.
			setManual(true);
			if (text.current) window.getSelection()?.selectAllChildren(text.current);
			toast.info((translate) => translate("admin.manualCopy"));
		}
	}
	return (
		<div className="flex flex-wrap items-center gap-x-2">
			<span id={id}>
				<span ref={text} className="select-all" title={display !== value ? value : undefined}>
					{manual ? value : display}
				</span>
				{contact.extension && (
					<span className="ml-2 text-sm text-ink-secondary">
						{t("people.extension")} {contact.extension}
					</span>
				)}
			</span>
			<div className="flex flex-wrap items-center gap-x-1">
				{actions && (
					<a className={actionStyle} href={actions.href} aria-describedby={id}>
						{t("people.call")}
					</a>
				)}
				{actions?.pause && (
					<a className={actionStyle} href={actions.pause} aria-describedby={id}>
						{t("people.callPause", { extension: contact.extension })}
					</a>
				)}
				{actions?.message && (
					<a className={actionStyle} href={actions.message} aria-describedby={id}>
						{t("people.message")}
					</a>
				)}
				<Button
					variant="ghost"
					size="sm"
					onClick={copy}
					onBlur={() => setManual(false)}
					aria-describedby={id}
				>
					{t("admin.copy")}
				</Button>
			</div>
		</div>
	);
}

/** Numbers, and anything no longer used, get a row of actions instead of one link. */
function hasActions(contact: Contact) {
	return isTaxId(contact) || PHONE_KINDS.includes(contact.kind) || contact.status === "retired";
}

function Details({ contacts }: { contacts: Contact[] }) {
	const display = useNumberDisplay(usePeopleSettings().data?.preferences);
	const t = useT();
	return (
		<dl className="divide-y divide-hairline">
			{contacts.map((contact) => (
				<div className="grid items-baseline gap-x-3 py-2 sm:grid-cols-[7rem_1fr]" key={contact.id}>
					<dt className="flex flex-wrap items-center gap-1 text-sm text-ink-secondary">
						{t(`people.contact.${contact.kind}`)} {contact.label}
						{contact.isPrimary && <Badge tone="brand">{t("people.primary")}</Badge>}
						{contact.status === "retired" && <Badge>{t("people.retired")}</Badge>}
					</dt>
					<dd className="min-w-0 whitespace-pre-wrap">
						{[contact.value, contact.valueLatin].map((value, index) => {
							if (!value) return null;
							const key = index === 0 ? "local" : "latin";
							if (hasActions(contact)) {
								return (
									<ContactRow
										key={key}
										contact={contact}
										value={value}
										display={display(contact.kind, value)}
									/>
								);
							}
							const href = contactActions(contact, value)?.href;
							return href ? (
								<a
									key={key}
									className={
										contact.kind === "address" && index === 1 && contact.value
											? "flex min-h-11 items-start text-sm text-ink-secondary hover:underline"
											: contact.kind === "address" && contact.valueLatin
												? "flex min-h-11 items-end text-brand-700 hover:underline"
												: "flex min-h-11 items-center text-brand-700 hover:underline"
									}
									href={href}
									target={href.startsWith("http") ? "_blank" : undefined}
									rel="noreferrer"
								>
									{value}
								</a>
							) : (
								<p key={key}>{value}</p>
							);
						})}
						{contact.extension && !hasActions(contact) && (
							<span className="text-sm text-ink-secondary">
								{t("people.extension")} {contact.extension}
							</span>
						)}
					</dd>
				</div>
			))}
		</dl>
	);
}

function Role({
	person,
	role,
	merge,
}: {
	person: PersonDetail;
	role: Identity;
	merge: () => void;
}) {
	const online = useOnline();
	const { language } = useLanguage();
	const t = useT();
	const cards = person.cards.filter((card) => role.cardIds.includes(card.id));
	return (
		<Card as="article" className="space-y-3 overflow-visible!" padding="sm">
			<div className="flex flex-wrap items-center gap-2">
				{role.organization && (
					<>
						<Link
							className="inline-flex min-h-11 max-w-full items-center hover:underline"
							to={`/organizations/${role.organization.id}`}
						>
							<BilingualText inline value={role.organization.name} />
						</Link>
						<Badge>{t(`people.org.${role.organization.kind}`)}</Badge>
					</>
				)}
				{role.isPrimary && <Badge tone="brand">{t("people.primary")}</Badge>}
				<Badge tone={role.isCurrent ? "success" : "warning"}>
					{t(role.isCurrent ? "people.current" : "people.past")}
				</Badge>
				{person.identities.length > 1 && (
					<Menu
						className="ml-auto [&>[role=menu]]:w-64"
						label={t("people.roleMenu")}
						items={[
							{
								id: "merge-role",
								label: t("people.mergeRole"),
								disabled: !online,
								onSelect: merge,
							},
						]}
					/>
				)}
			</div>
			{(role.startDate || role.endDate) && (
				<p className="text-sm text-ink-secondary">
					{role.startDate && formatDate(role.startDate, language)} –{" "}
					{role.endDate && formatDate(role.endDate, language)}
				</p>
			)}
			<BilingualText value={role.department} inline size="sm" />
			{role.titles.map((title) => (
				<div className="flex flex-wrap items-center gap-2" key={title.id}>
					<BilingualText value={title.title} inline />
					{!title.isCurrent && <Badge>{t("people.past")}</Badge>}
				</div>
			))}
			{role.note && <p className="whitespace-pre-wrap text-sm text-ink-secondary">{role.note}</p>}
			{role.contacts.length > 0 && <Details contacts={role.contacts} />}
			{cards.length > 0 && <CardWall cards={cards} />}
			<DigitalCard person={person} role={role.id} />
		</Card>
	);
}

function Relationship({ person }: { person: PersonDetail }) {
	const t = useT();
	const { language } = useLanguage();
	const card = earliest(person.cards);
	return (
		<section>
			<SectionHeader title={t("people.relationship")} />
			<Card className="space-y-2 text-sm" padding="sm">
				{card?.receivedDate && (
					<p>
						{t("people.met")} · {formatDate(card.receivedDate, language)}
					</p>
				)}
				{card?.occasion && (
					<p>
						{t("people.occasion")} · {card.occasion}
					</p>
				)}
				{card && (card.introducerText || card.introducerPersonId) && (
					<p>
						{t("people.introducer")} ·{" "}
						{card.introducerPersonId ? (
							<Link className="text-brand-700 underline" to={`/people/${card.introducerPersonId}`}>
								{card.introducerText || t("nav.personDetail")}
							</Link>
						) : (
							card.introducerText
						)}
					</p>
				)}
				<p>
					{t("people.lastContactedDate")} ·{" "}
					{person.lastContactedDate ? formatDate(person.lastContactedDate, language) : "—"}
				</p>
				<p>
					{t("people.nextFollowupDate")} ·{" "}
					{person.nextFollowupDate ? formatDate(person.nextFollowupDate, language) : "—"}
				</p>
				{person.nextFollowupNote && (
					<p className="whitespace-pre-wrap text-ink-primary">{person.nextFollowupNote}</p>
				)}
				{person.note && (
					<p className="whitespace-pre-wrap border-t border-hairline pt-2">{person.note}</p>
				)}
			</Card>
		</section>
	);
}

export function Detail({ id }: { id: string }) {
	const result = usePerson(id);
	const share = new URLSearchParams(useSearch()).get("share");
	const [moving, setMoving] = useState<{ person: PersonDetail; role: Identity } | null>(null);
	const t = useT();
	const [, go] = useLocation();
	const person = result.data;
	if (!person) return <Loading query={result} />;
	if (person.id !== id) return <RedirectedPerson key={id} person={person} id={id} />;
	return (
		<section
			aria-label={t("nav.personDetail")}
			className="min-w-0 space-y-5 [overflow-wrap:anywhere]"
		>
			<div className="space-y-3">
				{person.status === "archived" && (
					<Badge tone="warning">{t("people.choice.archived")}</Badge>
				)}
				<div className="flex items-center gap-4">
					<button
						type="button"
						className="shrink-0 cursor-pointer rounded-full"
						aria-label={t("people.photos")}
						onClick={() => document.getElementById("person-photos")?.scrollIntoView()}
					>
						<Portrait person={person} size={96} />
					</button>
					<div className="min-w-0">
						<h2>
							<Name person={person} large />
						</h2>
						<NamePartsNotice person={person} />
						<p className="text-sm text-ink-secondary">
							{[person.reading, person.nickname].filter(Boolean).join(" · ")}
						</p>
					</div>
				</div>
				<Problem actionError={null} error={result.error} retry={result.refetch} />
				<Actions person={person} />
			</div>
			{moving && <MergeRole {...moving} close={() => setMoving(null)} />}
			<StoppedGoogleContact person={person} />
			<RoleMergeNotice person={person} />
			{share && (
				<ShareFromCard
					key={share}
					person={person}
					cardId={share}
					close={() => go(`/people/${id}`, { replace: true })}
				/>
			)}
			{person.identities.length > 0 && (
				<section>
					<SectionHeader title={t("people.identities")} count={person.identities.length} />
					<div className="space-y-3">
						{person.identities.map((role) => (
							<Role
								key={role.id}
								person={person}
								role={role}
								merge={() => setMoving({ person, role })}
							/>
						))}
					</div>
				</section>
			)}
			{person.contacts.length > 0 && (
				<section>
					<SectionHeader title={t("people.contacts")} />
					<Card padding="sm">
						<Details contacts={person.contacts} />
					</Card>
				</section>
			)}
			<Relationship person={person} />
			<section>
				<SectionHeader title={t("nav.tags")} count={person.tags.length} />
				<Tags person={person} />
			</section>
			<section>
				<SectionHeader title={t("people.cards")} count={person.cards.length} />
				{person.cards.length ? (
					<CardWall cards={person.cards} />
				) : (
					<EmptyState
						titleAs="h3"
						title={t("people.noCards")}
						action={
							<Button variant="secondary" onClick={() => go("/capture")}>
								{t("nav.capture")}
							</Button>
						}
					/>
				)}
			</section>
			<Photos person={person} />
		</section>
	);
}
