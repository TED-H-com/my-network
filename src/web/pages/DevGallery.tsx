import { Building2, Copy, Edit3, Inbox, Mail, Plus, Sparkles, Trash2 } from "lucide-react";
import { useState } from "react";
import { type Bilingual, bilingual, EMPTY_BILINGUAL } from "../../shared/bilingual.ts";
import { TAG_CATEGORIES, type TagCategory } from "../../shared/vocab.ts";
import { usePageHeader } from "../app/PageHeader.tsx";
import { formatDate, formatRelativeDay, useLanguage, useT } from "../i18n/index.tsx";
import {
	Avatar,
	Badge,
	BilingualField,
	BilingualText,
	Button,
	Card,
	Checkbox,
	DateField,
	Dialog,
	EmptyState,
	ErrorBoundary,
	ErrorState,
	FormField,
	IconButton,
	ListRow,
	LoadMore,
	Menu,
	OfflineBanner,
	SearchInput,
	SectionHeader,
	SegmentedControl,
	Select,
	Sheet,
	Skeleton,
	Spinner,
	Switch,
	Tabs,
	TagChip,
	TextArea,
	TextField,
	useConfirm,
	useToast,
} from "../ui/index.ts";

function DeliberateCrash({ crash }: { readonly crash: boolean }) {
	if (crash) {
		throw new Error("Simulated render crash in DevGallery");
	}
	return <p className="m-0 text-sm text-ink-secondary">ErrorBoundary child healthy.</p>;
}

export default function DevGallery() {
	const t = useT();
	const { language } = useLanguage();
	const toast = useToast();
	const confirm = useConfirm();

	usePageHeader({
		title: "UI Primitives Gallery (DEV)",
		back: "/cards",
	});

	const [textVal, setTextVal] = useState("範例科技股份有限公司");
	const [notesVal, setNotesVal] = useState("2026 台北電腦展交換名片，約下週三跟進。");
	const [orgKind, setOrgKind] = useState("company");
	const [followupDate, setFollowupDate] = useState("2026-12-30");
	const [checkedA, setCheckedA] = useState(true);
	const [checkedB, setCheckedB] = useState(false);
	const [switchOn, setSwitchOn] = useState(true);
	const [segment, setSegment] = useState<"all" | "primary" | "history">("all");
	const [searchQuery, setSearchQuery] = useState("");
	const [debouncedQuery, setDebouncedQuery] = useState("");
	const [personName, setPersonName] = useState<Bilingual>(bilingual("王大明", "David Wang"));
	const [activeTab, setActiveTab] = useState<"roles" | "cards" | "notes">("roles");
	const [tags, setTags] = useState<readonly { id: string; name: string; category: TagCategory }[]>(
		TAG_CATEGORIES.map((category, index) => ({
			id: `tag-${index}`,
			name: `${t(`tagCategories.${category}`)}範例`,
			category,
		})),
	);
	const [dialogOpen, setDialogOpen] = useState(false);
	const [sheetOpen, setSheetOpen] = useState(false);
	const [confirmResult, setConfirmResult] = useState<string>("—");
	const [moreCount, setMoreCount] = useState(1);
	const [shouldCrash, setShouldCrash] = useState(false);

	return (
		<div className="flex flex-col gap-10 pb-12">
			{/* Buttons & IconButtons */}
			<section className="flex flex-col gap-3">
				<SectionHeader title="Buttons & IconButtons" />
				<Card className="flex flex-col gap-4">
					<div className="flex flex-wrap items-center gap-3">
						<Button variant="primary" leadingIcon={Plus}>
							Primary
						</Button>
						<Button variant="secondary" leadingIcon={Edit3}>
							Secondary
						</Button>
						<Button variant="ghost">Ghost</Button>
						<Button variant="danger" leadingIcon={Trash2}>
							Danger
						</Button>
						<Button variant="primary" loading>
							Loading
						</Button>
						<Button variant="secondary" disabled>
							Disabled
						</Button>
					</div>
					<div className="flex flex-wrap items-center gap-3">
						<Button size="sm" variant="secondary">
							Small (44px target)
						</Button>
						<Button size="md" variant="secondary">
							Medium
						</Button>
						<Button size="lg" variant="primary">
							Large
						</Button>
						<IconButton icon={Plus} label="Add" variant="primary" />
						<IconButton icon={Mail} label="Email" variant="secondary" />
						<IconButton icon={Copy} label="Copy" variant="ghost" />
						<IconButton icon={Trash2} label="Delete" variant="danger" />
						<IconButton icon={Sparkles} label="Loading" variant="secondary" loading />
					</div>
				</Card>
			</section>

			{/* Bilingual Signature Controls */}
			<section className="flex flex-col gap-3">
				<SectionHeader title="BilingualField & BilingualText" />
				<Card className="flex flex-col gap-5">
					<BilingualField
						label="姓名 / Name"
						required
						normalizeOnBlur
						value={personName}
						onChange={setPersonName}
						hint="雙語並列保存，不自動翻譯"
					/>
					<div className="grid grid-cols-1 gap-4 border-t border-hairline pt-4 sm:grid-cols-3">
						<div>
							<p className="m-0 mb-1 text-xs text-ink-tertiary">Both scripts ({language})</p>
							<BilingualText value={personName} size="lg" />
						</div>
						<div>
							<p className="m-0 mb-1 text-xs text-ink-tertiary">Single script only</p>
							<BilingualText value={bilingual("", "Grace Hopper")} />
						</div>
						<div>
							<p className="m-0 mb-1 text-xs text-ink-tertiary">Empty Bilingual (renders null)</p>
							<div className="min-h-6 rounded border border-dashed border-hairline px-2 py-1 text-xs text-ink-tertiary">
								<BilingualText value={EMPTY_BILINGUAL} />
								(empty)
							</div>
						</div>
					</div>
				</Card>
			</section>

			{/* Form Controls */}
			<section className="flex flex-col gap-3">
				<SectionHeader title="Form Controls & SearchInput" />
				<Card className="flex flex-col gap-5">
					<SearchInput
						value={searchQuery}
						onValueChange={setSearchQuery}
						onSearch={setDebouncedQuery}
					/>
					<p className="m-0 text-xs text-ink-secondary">
						Debounced search value: <code>{debouncedQuery || "(empty)"}</code>
					</p>

					<div className="grid grid-cols-1 gap-4 md:grid-cols-2">
						<TextField
							label="組織名稱"
							required
							value={textVal}
							onValueChange={setTextVal}
							hint="請輸入完整法定名稱"
						/>
						<TextField
							label="電子郵件（錯誤狀態）"
							defaultValue="not-an-email"
							error="電子郵件格式不正確"
						/>
						<Select
							label="組織類型"
							value={orgKind}
							onValueChange={setOrgKind}
							options={[
								{ value: "company", label: "公司 Company" },
								{ value: "association", label: "協會 Association" },
								{ value: "foundation", label: "基金會 Foundation" },
							]}
						/>
						<DateField
							label="下次跟進日期"
							value={followupDate}
							onValueChange={setFollowupDate}
							hint={`${formatDate(followupDate || "2026-12-30", language)} · ${formatRelativeDay(followupDate || "2026-12-30", "2026-12-26", language)}`}
						/>
					</div>

					<TextArea label="備註" value={notesVal} onValueChange={setNotesVal} />

					<FormField label="獨立 FormField 包裝器" hint="可包裝任意自訂控制項">
						<SegmentedControl
							value={segment}
							onChange={setSegment}
							options={[
								{ value: "all", label: "全部身分" },
								{ value: "primary", label: "主要職務" },
								{ value: "history", label: "歷任紀錄" },
							]}
						/>
					</FormField>

					<div className="grid grid-cols-1 gap-3 border-t border-hairline pt-4 md:grid-cols-2">
						<div className="flex flex-col">
							<Checkbox
								checked={checkedA}
								onCheckedChange={setCheckedA}
								label="設為主要聯絡方式"
								description="顯示於聯絡人清單摘要"
							/>
							<Checkbox
								checked={checkedB}
								indeterminate={!checkedB}
								onCheckedChange={setCheckedB}
								label="部分選取狀態 (Indeterminate)"
							/>
						</div>
						<Switch
							checked={switchOn}
							onCheckedChange={setSwitchOn}
							label="啟用離線快取"
							description="允許無網路時瀏覽最近開啟的名片"
						/>
					</div>
				</Card>
			</section>

			{/* Avatars, Badges & TagChips */}
			<section className="flex flex-col gap-3">
				<SectionHeader title="Avatar, TagChip & Badge" count={tags.length} />
				<Card className="flex flex-col gap-5">
					<div className="flex flex-wrap items-end gap-4">
						<Avatar size={32} name={bilingual("王大明", "David Wang")} />
						<Avatar size={40} name={bilingual("", "David Wang")} />
						<Avatar size={56} name={bilingual("林雅婷", "Yating Lin")} />
						<Avatar size={96} src="/icon.svg" name={bilingual("我的人脈", "My Network")} />
						<Avatar size={40} />
					</div>

					<div className="flex flex-wrap items-center gap-2">
						{tags.map((tag) => (
							<TagChip
								key={tag.id}
								label={tag.name}
								category={tag.category}
								onRemove={() => setTags((prev) => prev.filter((item) => item.id !== tag.id))}
							/>
						))}
					</div>

					<div className="flex flex-wrap items-center gap-2">
						<Badge tone="neutral">Neutral</Badge>
						<Badge tone="brand">Brand 12</Badge>
						<Badge tone="success">Confirmed</Badge>
						<Badge tone="warning">Pending review</Badge>
						<Badge tone="danger">Failed</Badge>
					</div>
				</Card>
			</section>

			{/* Cards, ListRow, Tabs & Menu */}
			<section className="flex flex-col gap-3">
				<SectionHeader
					title="Card, ListRow, Tabs & Menu"
					action={
						<Menu
							triggerText="操作選單"
							items={[
								{
									id: "copy",
									label: "複製聯絡資訊",
									icon: Copy,
									onSelect: () => toast.info("已複製聯絡資訊"),
								},
								{
									id: "delete",
									label: "封存名片",
									icon: Trash2,
									danger: true,
									onSelect: () => toast.error("已示範危險選單動作"),
								},
							]}
						/>
					}
				/>
				<div className="grid grid-cols-1 gap-4 md:grid-cols-2">
					<Card padding="sm">
						<ListRow
							leading={<Avatar size={40} name={personName} />}
							title={<BilingualText value={personName} inline />}
							subtitle="範例科技股份有限公司 · 技術長 CTO"
							trailing={<Badge tone="brand">3 張名片</Badge>}
							href="/cards"
						/>
						<ListRow
							leading={
								<span className="inline-flex size-10 items-center justify-center rounded-full bg-surface-subtle text-ink-secondary">
									<Building2 aria-hidden="true" className="size-5" />
								</span>
							}
							title="點擊觸發 Toast"
							subtitle="按鈕模式 ListRow"
							onClick={() => toast.success("ListRow 按鈕已觸發")}
						/>
					</Card>

					<Card tinted>
						<Tabs
							value={activeTab}
							onChange={setActiveTab}
							tabs={[
								{
									value: "roles",
									label: "多重身分",
									badge: <Badge tone="brand">2</Badge>,
									content: (
										<p className="m-0 text-sm text-ink-secondary">
											同一人可同時擁有公司職務、公會理事與基金會顧問等多重身分。
										</p>
									),
								},
								{
									value: "cards",
									label: "名片影像",
									content: (
										<p className="m-0 text-sm text-ink-secondary">正反面原圖與裁切矯正圖並列。</p>
									),
								},
								{
									value: "notes",
									label: "互動紀錄",
									content: <p className="m-0 text-sm text-ink-secondary">記錄見面場合與介紹人。</p>,
								},
							]}
						/>
					</Card>
				</div>
			</section>

			{/* Overlays: Dialog, Sheet, Confirm, Toast */}
			<section className="flex flex-col gap-3">
				<SectionHeader title="Overlays: Dialog, Sheet, useConfirm & useToast" />
				<Card className="flex flex-wrap items-center gap-3">
					<Button variant="secondary" onClick={() => setDialogOpen(true)}>
						Open Dialog
					</Button>
					<Button variant="secondary" onClick={() => setSheetOpen(true)}>
						Open Sheet
					</Button>
					<Button
						variant="secondary"
						onClick={async () => {
							const ok = await confirm({
								title: "確定要合併這兩位聯絡人嗎？",
								description: "合併後將保留雙方的所有名片、組織身分與歷史職稱。",
								tone: "danger",
							});
							setConfirmResult(ok ? "Confirmed (true)" : "Cancelled (false)");
						}}
					>
						useConfirm() ({confirmResult})
					</Button>
					<Button variant="ghost" onClick={() => toast.info("一般通知訊息")}>
						Toast Info
					</Button>
					<Button variant="ghost" onClick={() => toast.success("名片已儲存")}>
						Toast Success
					</Button>
					<Button
						variant="ghost"
						onClick={() =>
							toast.showToast({
								variant: "info",
								message: t("app.updateAvailable"),
								action: { label: t("app.reload"), onClick: () => toast.info("Reload clicked") },
							})
						}
					>
						Toast SW Update
					</Button>
				</Card>

				<Dialog
					open={dialogOpen}
					onClose={() => setDialogOpen(false)}
					title="編輯名片備註"
					description="Focus trap、Escape 關閉與背景捲動鎖定皆已啟用。"
					footer={
						<>
							<Button variant="secondary" onClick={() => setDialogOpen(false)}>
								{t("common.cancel")}
							</Button>
							<Button variant="primary" onClick={() => setDialogOpen(false)}>
								{t("common.confirm")}
							</Button>
						</>
					}
				>
					<TextField label="見面場合" defaultValue="2026 COMPUTEX 南港展覽館" />
				</Dialog>

				<Sheet
					open={sheetOpen}
					onClose={() => setSheetOpen(false)}
					title="篩選條件"
					description="手機上為底部面板，桌面版為右側滑出面板。"
					footer={
						<Button variant="primary" fullWidth onClick={() => setSheetOpen(false)}>
							套用篩選
						</Button>
					}
				>
					<div className="flex flex-col gap-4">
						<Checkbox defaultChecked label="僅顯示待跟進聯絡人" />
						<Checkbox label="包含歷任職稱" />
					</div>
				</Sheet>
			</section>

			{/* States: Empty, Error, Skeleton, Spinner, LoadMore, OfflineBanner, ErrorBoundary */}
			<section className="flex flex-col gap-3">
				<SectionHeader title="States, Feedback, LoadMore & ErrorBoundary" />
				<OfflineBanner />
				<div className="grid grid-cols-1 gap-4 md:grid-cols-2">
					<EmptyState
						icon={Inbox}
						title="沒有待確認項目"
						description="所有 AI 辨識欄位與人臉配對皆已確認完畢。"
						action={<Button variant="secondary">檢視名片</Button>}
					/>
					<ErrorState onRetry={() => toast.info("Retry clicked")} />
				</div>

				<ErrorState compact title="網路連線逾時" onRetry={() => toast.info("Compact retry")} />

				<Card className="flex flex-col gap-4">
					<div className="flex items-center gap-4">
						<Spinner size="sm" />
						<Spinner size="md" />
						<Spinner size="lg" />
						<Skeleton variant="circle" />
						<div className="flex-1">
							<Skeleton variant="line" lines={2} />
						</div>
					</div>
					<LoadMore
						hasMore={moreCount < 3}
						autoLoad={false}
						onLoadMore={() => setMoreCount((c) => c + 1)}
					/>
				</Card>

				<Card className="flex flex-col gap-3">
					<div className="flex items-center justify-between">
						<span className="text-sm font-medium text-ink-primary">ErrorBoundary 測試</span>
						<Button variant="secondary" size="sm" onClick={() => setShouldCrash((prev) => !prev)}>
							{shouldCrash ? "恢復元件" : "觸發錯誤"}
						</Button>
					</div>
					<ErrorBoundary
						fallback={({ error, reset }) => (
							<ErrorState
								compact
								title={error.message}
								onRetry={() => {
									setShouldCrash(false);
									reset();
								}}
							/>
						)}
					>
						<DeliberateCrash crash={shouldCrash} />
					</ErrorBoundary>
				</Card>
			</section>
		</div>
	);
}
