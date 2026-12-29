# My Network 我的人脈

[![CI](https://github.com/TED-H-com/my-network/actions/workflows/ci.yml/badge.svg)](https://github.com/TED-H-com/my-network/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/TED-H-com/my-network)](https://github.com/TED-H-com/my-network/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**A private business card manager you host yourself.** One person can hold many roles and cards,
every name, organization, title and address is kept in Chinese and English side by side, a photo of the
person's face ties their cards together, and the cards come back out: as a true-size scan sheet, as a
re-typeset bilingual digital card per role with a vCard QR code, and as files your phone and Google Contacts
can import without mangling the Chinese address.

[繁體中文](README.md) · [Project site](https://ted-h-com.github.io/my-network/) ·
[v0.1.0 release](https://github.com/TED-H-com/my-network/releases/tag/v0.1.0)

<p>
<img src="docs/screenshots/person-390-en.webp" width="200" alt="A person with three roles in three organizations">
<img src="docs/screenshots/digital-card-390-en.webp" width="200" alt="Digital card of one role with a vCard QR code">
<img src="docs/screenshots/cards-390-en.webp" width="200" alt="Card wall with automatically cropped cards">
</p>

<img src="docs/screenshots/people-1440-en.webp" width="820" alt="Contact list with the selected person beside it">

All screenshots show invented people and organizations, created through the product's own API by
`npm run showcase`; the face photos are synthetic composites (see [Development](#development)).

## Why

Card scanner apps photograph the front and back, run OCR and give you one note field and a category. Address
books keep one company and one title per person and push everything else into notes; typed into Google Contacts,
a Chinese address comes back as an odd English one. Tools on the market either read Chinese poorly or cannot keep several
titles, and above all cannot keep Chinese and English at the same time.

My Network is built around the opposite assumptions:

| Problem | What My Network does |
|---|---|
| One company and title per contact | A person has many **roles** (up to 100). Each role has an organization, a department, current and past titles, its own phones, e-mails and addresses, and the cards it came from. |
| Chinese or English, not both | Every name, organization, department, title and address has a **local-script** and a **Latin-script** field. The AI is told to copy each as printed and never to translate or romanize. |
| Guessing OCR | A value the AI is unsure of is kept exactly as it reads it and marked **待確認 (to confirm)**; a value it cannot read at all stays empty and is marked too. Nothing the card does not print is filled in. QR codes on the card are decoded locally and used as facts. |
| Duplicates merged behind your back | Matching **always asks first**: a new card that looks like someone you know becomes a question on the Review screen. Nothing is overwritten or deleted without a change log entry, and merges can be undone. |
| Cards scattered across apps | A photo of the person's **face** links every card and role to one person, and finds them again from a new photo. |
| Cards only go in | Cards come back out: an A4/Letter **true-size scan sheet** of the card photos, a **digital card** per role (SVG, PNG, print sheet) with a vCard QR code, including your own cards, and exports for phones and Google Contacts. |

## How it fits together

```mermaid
flowchart LR
    Photo[Card photo<br/>front + back] -->|crop, rotate, perspective| Card
    Card -->|AI reading<br/>your provider| Draft[Draft<br/>待確認 marks]
    QR[QR code on card] -->|decoded locally| Draft
    Draft -->|you confirm| Person
    Face[Face photo] -->|local face model| Person
    Person --> Role1[Role: organization,<br/>titles, contacts]
    Person --> Role2[Role ...]
    Role1 --> Out1[Digital card<br/>SVG / PNG / print sheet<br/>+ vCard QR]
    Card --> Out2[A4 true-size<br/>scan sheet]
    Person --> Out3[vCard 3.0 / 4.0, CSV,<br/>Google CSV, JSON, ICS]
```

One TypeScript code base: a Hono HTTP server with a React web app (installable as a PWA), a CLI, and an MCP
server, over one data layer that runs on **SQLite + local files** (default) or **Supabase** (Postgres + Storage).

```
src/shared/   data shapes shared by server and web (zod)
src/server/   config, database (Kysely), blob store, imaging, faces, AI adapters, domain, HTTP, MCP
src/web/      React web app, Traditional Chinese first, English second
src/cli/      the mynetwork command
tools/        local AI mock upstream, benchmark runner, showcase
site/         the project site (GitHub Pages) and its in-browser card designer
test/         fixtures, integration helpers, Playwright end-to-end tests
```

## Quickstart

Needs Docker with Compose v2.24 or newer. These steps use the default passphrase sign-in.

```sh
git clone https://github.com/TED-H-com/my-network.git && cd my-network
scripts/install.sh            # builds the image, keeps data in ~/my-network-data, listens on 127.0.0.1:8787
# open http://127.0.0.1:8787, enter the one-time setup code the installer printed, choose a passphrase
```

`scripts/install.sh --help` lists the options (`--data`, `--bind`, `--port`, `--time-zone`, `--yes`). Without the
script, run `cp .env.example .env`, create the data folder writable by UID 1000 and run `docker compose up -d --build`.
For passphrase sign-in, read the setup code with `docker compose logs my-network`.

Without Docker (Node 22.18 or newer):

```sh
npm ci && npm run build
node dist/cli/main.js serve --data-dir ~/my-network-data    # prints a code if passphrase setup is required
```

PNG and PDF cards are set in the system's fonts: install Noto Sans CJK (`fonts-noto-cjk` on Debian or Ubuntu) so
Chinese and Japanese text does not turn into boxes. `node dist/cli/main.js doctor` checks for it.

The server listens on `127.0.0.1` only. To use it from your phone, put it behind HTTPS on a network you control,
for example `tailscale serve --bg 8787` on the host. Set `MYNETWORK_PUBLIC_URL` to that HTTPS origin for
calendar links and the Google OAuth callback. Digital-card QR codes contain the role’s vCard data directly.

The official Docker image trusts loopback and the container's IPv4 and IPv6 default gateways, detected at
startup. This lets a reverse proxy on the host forward client IPs in `X-Forwarded-For` so failed sign-ins
from unrecognised browsers count separately by IP. Outside the image, only loopback is trusted by default.
If an older `.env` sets `MYNETWORK_TRUSTED_PROXIES=127.0.0.1,::1`, remove that line and recreate the container
to enable detection. Run `docker compose exec my-network mynetwork doctor` to see the list and its source.
With `network_mode: host` the default gateway is your router, so set `MYNETWORK_TRUSTED_PROXIES=127.0.0.1,::1`
there; a proxy on the same host reaches the server over loopback.

**AI card reading is optional.** In Settings → AI card reading, choose a provider and model. Gemini, Claude
and OpenAI require an API key. For an OpenAI-compatible server, enter its base URL and model ID.
The key is optional if the server allows it. For environment setup, set `MYNETWORK_AI_PROVIDER`,
`MYNETWORK_AI_MODEL` and the required key or URL. Setting the provider makes the app use only the
AI connection settings from the environment. They appear read-only in Settings. Without AI, you can
still store, crop and search cards, read QR codes and enter details yourself.

**Editing settings on two devices.** The export and calendar language, default phone region, AI connection,
face thresholds (including suggestions) and Google Contacts selection and schedule follow changes on other
devices in fields you haven’t edited. Selecting the same Google Contacts tags in a different order
doesn’t count as a change. If a save finds a change you haven’t seen, the form keeps your edits
and shows the saved values. Review them, then choose **Apply mine over these** or **Use the saved values**.
[API clients](docs/api.md#settings) must include the original values in `base` or send `base: null` to overwrite them.

## Features

- **Capture.** Photograph or upload front and back. The card is found and cropped, rotated and
  perspective-corrected automatically, with four-corner manual adjustment; the original stays beside the crop.
  Once the signed-in app has loaded online, you can open **Add card** for the first time offline.
  Photos and meeting details stay in this browser until the server confirms the upload.
- **Reading.** One AI call per card through Gemini, Claude, OpenAI or any OpenAI-compatible server. Traditional
  and Simplified Chinese, English and Japanese are copied as printed, never translated. QR codes (vCard, MECARD,
  URL, LINE, WeChat) are decoded on the server. When a vCard QR code has no formatted name, the draft puts
  Chinese, Japanese and Korean family names first. It keeps distinct extensions on the same phone number.
  Unclear values are marked 待確認.
- **People and roles.** Many roles per person (up to 100, each with up to 50 current and past titles);
  organizations of eight kinds (company, association, guild, foundation, academic, government, nonprofit, other);
  contact details per role or per person; tags in five categories plus your own.
  On desktop, the contact shown beside the list stays in place when rows reorder. Changing the search or
  filters, or losing that contact from the results, selects the first match again.
  If a save finishes after you leave the editor, a notification links to the saved record and keeps your current screen open.
  If a shared tag or organization changes your contact while you edit, the editor keeps your draft and flags the conflict.
  On the Tags screen, a rename or category change elsewhere leaves your draft beside the saved version.
  Load that version or overwrite it with your draft. If the tag disappears, you can save the draft as a new tag.
  Fields lock during a save and keep your draft if it fails. If a new contact’s save reply is lost,
  retry without changes in the same editor to open the saved contact. If you change the draft
  before retrying, the editor keeps your changes and links to the saved contact. Neither retry creates a duplicate.
- **Relationship.** Received date, occasion, introducer (free text or a linked person), personal notes, last
  contacted, next follow-up with a note; follow-ups due today and overdue on the dashboard, and a private calendar
  feed (ICS) your phone calendar can subscribe to.
- **Review.** Uncertain fields, likely duplicate people, face matches and AI tag suggestions, each one a
  question you answer. Undo applies only to the merge you were shown, even if the same records are merged again.
  If a merge or undo changes a question while your answer is being saved, reload and check it again. Undo keeps questions you’ve already dismissed closed.
  If another window answers while you’re correcting a field, Review keeps your text on screen so you can copy it and open the contact. It doesn’t apply the correction automatically.
  If your answer fails after the question disappears, Review shows the contact name and reason until you dismiss the notice.
  In Review, choose **Scan all contacts for duplicates** or run `mynetwork scan-duplicates` to check active contacts in the background. The scan skips pairs you’ve answered and leaves new questions in Review, even if you cancel.
  The result shows when the scan finished.
  The server runs duplicate scans and face threshold measurements one at a time. It can still prepare new cards during either task.
  Pending questions follow the contact and role you keep. Undo independent contact merges in either order. When a duplicate question reopens, it follows each person through any remaining merges. Once you undo them all, the question returns to the original pair. Decisions to keep people or roles separate still stand.
  Review enables **Merge**, **Different people** and **Dismiss** only when both contacts match the question.
  If a merge or undo changes the pair you saw, Review leaves your answer unsaved and shows the current pair so you can decide again.
  The preview shows which roles will move or combine and counts cards on both contacts, including archived cards, that would list the holder as introducer. Merging clears those links. Undo restores them unless you’ve changed them since.
  Distinct extensions and address translations stay visible on the contact you keep.
  When roles at the same organization differ in department, dates or titles, both stay visible. In Review, preview a role merge or keep them separate.
  The preview counts separate roles and details with a new extension, label, translation or status. If the result exceeds an edit limit, the preview warns you and the merge stops without losing data.
  When you undo a contact merge, later titles, contact details and card links stay with the contact you kept. This includes translations and phone extensions added to existing entries. The other contact gets the original values back. Undo leaves changed or recreated card links and later card assignments in place and tells you what stayed. If a later role merge used any of these records, undo the indicated role merge first.
  If you combine a tag the keeper already had with a tag copied during the merge, undo keeps the combined tag.
  If you combine tags copied by two contact merges, undoing the earlier merge removes the combined tag from the keeper.
  Undo keeps tags you added back, renewed face rejections and your newer choice of profile. It removes only the note added by that merge. If you edited the combined note, undo leaves it intact and asks you to check it.
  Only older merges without copy tracking can trigger an uncertain origin notice. Undo removes identifiable copies of tags and face rejections and lists the ones it cannot identify.
  Undo updates the stored department in open title questions. Questions about cards that stayed with the contact you kept stay with those cards.
  Permanent deletion clears the contact’s private data from shared merge history and Review, including answered questions, even after undo. The other contact’s merge entry keeps only IDs, the action and the time. You cannot recover a deleted contact by undoing a merge.
  Cards, photos and faces you reassigned after undo keep their open and answered questions. The same applies to cards already in drafts. If you keep the deleted contact’s cards, they return to drafts without that contact’s questions. Questions about other people and unassigned faces stay. If a question about other people links to the deleted contact only through a merge, Review removes just that link. In the remaining title questions, Review keeps the printed details and your answers and removes the deleted contact’s stored details.
  You can still undo other merges. If deletion removed a field’s previous value, undo leaves that field unchanged and asks you to check it.
  On a contact’s page, merge two roles manually to combine titles, contact details and card links. You can undo the merge until the roles change. Organizations stay separate.
  Undo chained organization merges in reverse order. Undo stops if a moved role was deleted or reassigned,
  even if it later returned to the same organization. It also stops if the organization you kept would
  have no name in either script, or if an older merge lacks the history needed to verify moved roles.
  Merging or undoing refreshes search for all members. Saved card drafts follow the chain to the active organization.
- **Search.** Keywords across both scripts, phones, e-mails and notes; filters by tag, organization kind, dates,
  follow-up and face; an optional question in plain language that the AI turns into those same filters; find a
  person from a photo of their face. Search and duplicate checks match Traditional and Simplified Chinese
  in either direction and preserve the original text. Search keys are rebuilt automatically after an
  upgrade that changes how they are generated and after every restore.
- **Output.** Digital card per role in three templates (classic, modern, minimal), Chinese, English or both,
  as SVG, PNG (300 or 600 dpi) or a print sheet with crop marks. If the vCard is too large for the QR code,
  it drops social accounts, “Other” entries and fax, then websites and addresses, then the department and
  the second script of the name, organization and titles. The smallest version keeps the name, organization
  if present, current titles, first phone or mobile number and first email address. If that still won’t fit,
  the card omits the QR code. The print layout uses the full details but can truncate text or omit lines
  that don’t fit. This also applies to your own profile under My card.
  You can also print an A4 or Letter scan sheet at true size (90×54, 91×55, 88.9×50.8, 85×55 or 85.6×54 mm).
  It uses the cropped card photos, or the originals when there is no crop.
- **Exports and backup.** See [Exports](#exports-and-interoperability). Backups are ZIP files that restore into an
  empty installation on either backend.
- **API and MCP.** A REST API with read or write tokens, and an MCP server (HTTP and stdio) so AI assistants can
  share the same address book.
- **Private by default.** One owner, passphrase sign-in by default, no telemetry. Nothing leaves the machine
  except configured AI calls, optional Google Contacts sends, a one-time face model download outside Docker and, if you
  choose the Supabase backend, your records and pictures, which then live in your own Supabase project.

## Where your data lives

| Backend | Records | Pictures |
|---|---|---|
| `local` (default) | `<data>/my-network.db` (SQLite, WAL) | `<data>/blobs/` (files named by SHA-256) |
| `supabase` | Postgres schema `mynetwork` | Storage bucket `my-network` |

`<data>` is `~/my-network-data` with the installer, `/data` inside the container, `./data` otherwise. It also holds
`master.key` (encrypts stored AI and Google credentials, so keep it with your backups) and, outside Docker, `models/` with the two
face model files.

**Photos.** Each card side keeps three pictures. The *original* is rotated according to EXIF, stripped of
metadata (including GPS) and limited to 4096 px on the longest side. The *crop* shows the card after
perspective correction, or the whole photo until you set the corners if no outline is found. Both use JPEG
quality 90. The WebP *thumbnail* measures up to 480 px on the longest side.
A portrait keeps the normalized original and a thumbnail. Face detection saves a separate crop for each
face it finds. Identical pictures are stored once.

Scheduled cleanup and backups remove unused pictures after a grace period. Uploading the same picture
renews that period. Cleanup rechecks each picture before deleting it, and other writes may wait for
the storage service to finish deleting that picture. Restore rechecks the archived pictures before
committing the records.

The server warms up OpenCV in a single worker thread as soon as it starts listening. That worker finds
card outlines and corrects perspective in order, leaving the HTTP event loop free to handle requests.
Sharp decodes and encodes images asynchronously.

At startup and periodically, the server checks for missing jobs. It rechecks each card before
queuing work so a photo or reading that just finished is left alone. If a job ended but the card
is still waiting, the server marks that step as failed so you can retry it.

**Upload queue.** Select the unsent count to see the queue. Uploads resume from any screen when you reconnect.
If saving on this device fails, **Retry** uses the original photos and your choice to include or skip meeting details.
If an upload finishes while you sign back in after a session expires, **Add card** shows the confirmation and
card link when you return. Reloading or signing out clears this confirmation.

Other ready cards get a turn before a failed upload retries. When the server specifies a delay, the queue
waits at least one second and honors longer delays even after a reload. Without a retry time, temporary failures
retry at increasing intervals. If the monthly quota runs out, choose **Retry** when quota is available again.
If the server refuses a photo, replace it in the queue to retry with the other photos and meeting details intact.

If the server received a card but its reply was lost, retrying cannot recreate a card you deleted.
The queue removes that entry and tells you. The server and backups retain only the capture key and time
for this check.

**Capacity.** There is no built-in limit on the number of people or cards. One person holds up to 100 roles,
a role up to 50 titles and 500 cards, and one card reading keeps up to 20 roles. Ordinary uploads default to
25 MiB per request (`MYNETWORK_MAX_UPLOAD_MB`, 1–200). Web backup inspection and restore have a separate
upload limit (`MYNETWORK_MAX_RESTORE_MB`, default 4096 MiB). See [Performance](#performance) for current
import timings and the [original benchmark report](site/src/data/bench.json) for the full suite.

**Backups.** Use Export & backup or `mynetwork backup [--no-photos]`. The ZIP includes contacts, cards,
settings and other records, with the pictures they reference unless you omit them. It excludes sessions,
sign-in secrets (including the passphrase hash), pending Google authorization and import previews, the job queue,
the private calendar link and the master key. It includes API token hashes. After restoring an older backup,
check Settings → API tokens and revoke any you no longer use. `mynetwork restore` inspects an archive
and restores it into an empty installation, which is also how you move between SQLite and Supabase.
If a backup marks several contacts as your profile, restore keeps every contact, clears the conflicting marks and lists the names. Edit the right contact and select **My profile**.
If restoring an archived contact would create a second active profile, clear **My profile** on one contact first.
The web app inspects one upload at a time and keeps only the last successful inspection for up to 30 minutes.

Before extracting any files, the web app and CLI check the combined size of all ZIP entries.
The uncompressed total must stay within both limits, four times the restore upload limit
(16 GiB by default) and 100 times the combined compressed size.

The Export & backup screen and the CLI show the schema upgrade before you confirm. Restore applies the intervening migrations to a
temporary copy of an older backup’s records. If the backup is newer, update My Network first. Unknown schemas are refused.

Restoring `test/fixtures/backups/v0.1.0.zip` took **201 ms on SQLite** and **717 ms on local Postgres 17**.
These are medians of three calls to `restoreInstallationBackup` after one warm-up per backend, each on a fresh
installation with local image storage (Intel Xeon Gold 6132, Node 24.22.1). Timing includes ZIP verification,
migration, all 93 images and cleanup.

## Exports and interoperability

| Format | What it carries | Meant for |
|---|---|---|
| vCard 3.0 | One name/organization/title with both scripts side by side, further roles summarized in the note, the whole address as printed in the street field | Phones and address books, including Google Contacts |
| vCard 4.0 | Every role, title and contact detail in full | Complete transfer to software that reads vCard 4.0 |
| CSV | 35 columns covering people, role history, contact details, tag categories and follow-up | Spreadsheets; imports back into My Network |
| Google Contacts CSV | Google's own column headers; both scripts in name, organization and title; the address verbatim | Google Contacts import |
| JSON | The complete records | Scripts and other tools |
| ICS feed | Follow-up dates | Phone and desktop calendars |
| ZIP backup | Records and optional pictures. See [backup exclusions](#where-your-data-lives). | Restore and moving between backends |

**What comes back when you import a file as new people**

- **vCard 4.0** (owner, one card per person) restores both scripts, reading, nickname, every role and ordered title, contact ownership and history, categorized tags, notes and follow-up. Keep the My Network properties intact. An embedded PHOTO becomes one normalized portrait.
- **My Network CSV** restores those same fields without photos. The header now ends in `title_order`, `contact_metadata` and `tag_categories`. Imports also accept the original 32-column files. Blank titles are ignored without changing which titles are current or past.
- **vCard 3.0** restores visible fields and recognizable role summaries. Accounts remain links or notes. Shared numbers, script boundaries, labels and role ownership can be ambiguous.
- **Google Contacts CSV** restores the main role, visible contact details and labels. Additional roles, accounts and follow-up remain in Notes. Address variants import separately.

Both address-book formats omit retired details and numbers on former roles in a per-person export. They flatten tag categories and can normalize numbers. For record IDs, timestamps, source cards and the full photo collection, use a ZIP backup with pictures.

Addresses are never split into city, region and postcode, and never romanized: the address goes out exactly as
it was printed, in the script it was printed in, with the Latin version beside it when the card had one.

Import reads vCard (2.1, 3.0, 4.0) and CSV files from Google Contacts, Outlook and similar address books, in
UTF-8, UTF-16, Big5, GB18030, Shift_JIS or EUC-KR. A preview shows the likely duplicates, and each match is
skipped unless you choose otherwise. On the Import screen you can instead add it as a separate person or merge it
into the person it matches; a merge only adds (new roles, titles and contact details, empty fields filled, the
imported note under a dated heading) and never overwrites what is stored. The command line skips matches or, with
`--duplicates new`, keeps them as separate people; it never merges.
The import preview shows which organization each role will use, including matches through former names.
You can choose a different existing organization before importing. Unmatched names are marked for creation.
My Network files distinguish organizations by kind and spelling. If one script is missing, a former
name can still match when the supplied name and kind identify a single destination.
If a manually selected organization is deleted before import, only that contact fails.

Facts about phone import behavior that the exports rely on, with sources: Android's vCard parser
([AOSP `com.android.vcard`](https://android.googlesource.com/platform/frameworks/opt/vcard)) keeps only digits,
`*`, `#` and a leading `+` in phone numbers, and turns `p` into a pause and `w` into a wait; the Google CSV header
names follow [Google's template](https://support.google.com/contacts/answer/15147365). How iPhones treat a pause
inside a phone number was not verified, so the extension format is a setting described by what it writes.

## Sync with Google Contacts

This optional connection was tested only with the local emulator. No real Google account was used.

1. Set `MYNETWORK_PUBLIC_URL` to the HTTPS origin where you sign in, restart My Network and open that address.
   In **Settings → Google Contacts**, copy the redirect URI `<MYNETWORK_PUBLIC_URL>/api/google/callback`.
2. In your [Google Cloud project](https://console.cloud.google.com/), enable the People API. Set up the
   [Google Auth Platform consent screen](https://developers.google.com/workspace/guides/configure-oauth-consent).
   For an external app in Testing, add your Google account under Audience → Test users. Under Data Access,
   add `openid`, `email` and `https://www.googleapis.com/auth/contacts`. The first two identify the
   [connected account](https://developers.google.com/identity/openid-connect/openid-connect).
3. Under Clients, [create an OAuth client](https://developers.google.com/workspace/guides/create-credentials)
   of type Web application. Add the exact URI under Authorized redirect URIs. Enter the client ID and secret
   in Settings, select **Connect Google** and approve access. Reconnect with the same account if prompted.
4. Choose everyone active or people with any selected tag. Save changes and choose **Send now**. Daily sync is
   off by default. When enabled, it runs once per local day and receives before sending. If the receive fails
   or you cancel it, the send is skipped and the next scheduled run is tomorrow. During a send, cancellation
   takes effect after the current batch.
   If a send cannot confirm its hold on Google for 30 seconds, for example because the database stops
   answering, it stops before the next change and retries automatically.

For an external app in **Testing** with Contacts access, the refresh token
[expires after 7 days](https://developers.google.com/identity/protocols/oauth2). Daily sync stops and Settings
asks you to reconnect. Publishing the app (**In production**) avoids that limit. An
[unverified app](https://support.google.com/cloud/answer/7454865) can have up to 100 new users and may show
a warning you can accept for your own app. For your account alone,
[Personal mode](https://console.cloud.google.com/auth/overview/personal) skips verification and the warning.

Choose **Receive now** or run `mynetwork google receive [--json]`. Every incoming change to a linked
person waits in **Review**. The unlinked count and date come from the last successful full read.
Importing contacts reduces that count by the number of new links.
Google may take several minutes to show recent changes. After the first full read, only changes are requested.
The sync token expires seven days after a full read. My Network then reads all contacts again and reuses
open questions.

To bring in existing Google contacts, choose **Preview import** in **Settings → Google Contacts**.
Open the ready preview and check the organization and action for each contact. Possible matches
and duplicates start as **Skip**. Confirm the import to create people or merge into selected matches.
Each saved person links to the original Google contact so later sends update it. A merge into someone
already linked keeps their existing link. The report flags those merges and skips contacts linked or
changed in Google since the preview. Preview again to see the latest values. Only labels managed by
My Network become tags. Birthdays go into notes.
The first manual or daily send leaves imported values unchanged in Google, even when names, phone
numbers or notes look different here. It sends local differences such as a number kept in a merge.

Only the owner can preview and apply in the web app. Google status in the CLI and MCP shows the pending
count and preview time for the connected account. Applying, replacing the preview, losing access,
switching accounts, disconnecting, starting over or restoring a backup clears it. The preview looks
up active matches when opened. Permanently deleted people disappear from the choices, and the
preview stores no copy of their names or job details.
A Google CSV import does not establish links.

**Take Google’s changes** applies unambiguous phone, email, website, nickname, reading and managed label
changes in one logged edit. Standard Google labels use the export language. Custom labels keep their
original wording. Review shows where new details will go. Work labels use the current primary
role when available. Other additions go to personal details. Edit names, organizations, titles, departments,
addresses, notes and ambiguous entries by hand. The next send replaces the parts My Network manages
unless you edit them first. **Keep mine** sends the affected fields back immediately. **Decide later** keeps
the person out of sends. Deleting a Google contact always leaves the person here.

Settings, `google status` and `get_google_sync_status` show the account and last send and receive. If the links belong to a
different account, you’ll see both addresses. Sync pauses until you reconnect the original account or confirm
**Start over with this account** in Settings. Starting over forgets local links, closes open Google questions
and clears pending creates and the sync token. Undoing a merge cannot bring back forgotten links, even if you
reconnect the original account. The original Google contacts stay in place. The next send creates all selected
contacts in the new account.

For selected contacts, My Network sends Google the same data as in Google CSV except `File As`.
This includes bilingual names, readings, nicknames, organization, department, titles,
current numbers with extensions, emails, verbatim addresses, websites, all
labels and notes (including other roles, accounts and follow-ups). No other records, photos, scans or private
vCard metadata are sent. The first send creates contacts for selected people without links, including CSV imports. Later sends
update only entries edited here and keep entries added in Google. Sending leaves Google changes you haven’t
reviewed for the next receive, even when you send another change to the same field.
Changing the export language updates
only entries that still match what My Network sent. It leaves Google edits and versions you kept alone.

My Network writes given, middle and family names, phonetic family name, prefix and suffix, the nickname value,
and the primary organization’s name, department and title. It writes type and value for phones, email and URLs,
and the notes value as plain text. When writing an address, it sends the type and the whole text in
both the formatted address and street fields, clearing old components such as city, postcode and country.
Untouched addresses keep their structure. My Network keeps other Google details, including extra
organizations and additional properties on matching contact values. When a name
changes, Google rebuilds the full name from its parts.

As long as the organization name matches, My Network sends only the parts you change here and keeps Google’s
other edits. When you change jobs, it puts the new organization first and automatically removes the old one
only if Google still has it as agreed, with no added details. If Google already lists an organization with
the new name once, Review asks which version to keep instead of adding a second one.

My Network stores a marker on each Google label it manages. If a label already has a tag’s name, My Network
adopts it and adds the marker. On the next send, renaming a tag renames its label. Deleting or merging a tag
removes the old label from linked contacts and a merge applies the remaining tag’s label. Empty labels stay
in Google. My Network maintains My Contacts membership and keeps stars and unmarked labels.

My Network compares contacts without holding the database write lock, then saves link changes and Review
questions in batches. You can keep saving edits while it compares contacts.
If Google accepts an update after the sync lock expires, Review won’t ask about labels added by that
update or ask again about a job change you already declined.

If Google rejects an entire update batch because a contact changed, My Network reads the contacts again,
compares the changes and retries any remaining updates once.

When edits conflict, Review shows what **Send mine** would change. **Keep Google’s** remembers your choice
until you edit that entry here again. **Decide later** keeps
the question open and skips the person on subsequent sends. Matching edits need no decision.
If you edit an entry by hand to match Google, the next read of that contact closes the question
when no differences remain. After sending, even a full read skips the matching edit.
If you and Google each remove one of two identical numbers, whichever copy you keep, numbers you added here
are sent without a question about the removal.

After you merge two people linked to different Google contacts, the next send asks in Review whether to delete
the extra contact in Google or keep it. Nothing is deleted unless you confirm deletion. Wait for Google to
finish before answering again, undoing the merge or permanently deleting the people involved. If the result
is uncertain, send again or answer the question in Review to check whether the contact is gone.
If you stopped sending a contact, merging and undoing keep that choice. You won’t be asked to delete it.

While Google Contacts sync is running, you can’t undo a contact or role merge or permanently delete a contact. Try again when sync finishes.

Undo restores unanswered Google questions that still apply, including **Decide later**. It closes questions
that show the other contact’s details, including where a new work number would go. The next send or receive
asks again if needed.

Permanently deleting the other contact after undo preserves the keeper’s last agreed values.
If you chose to keep a past job in Google, clearing a department or title copied by the merge preserves that choice.
This also applies if you take another job change after undo. If Google removed the past job, deletion clears its copied details from answered Review questions too.
Deletion also clears copied job details and nicknames from the Google values saved here, even if you took a Google change after undo. Pending sends and your choice to keep Google’s version still apply.
If a note you took from Google may still contain the other contact’s text, including account or role details, only a comparison marker is kept for that note.
Renaming the keeper or their organization does not prevent deletion from clearing copied details.
Notes you send after undo keep their comparison history, even if they repeat the other contact’s words.
If an older Google record lacks enough information to identify the source, Review may ask again.
Sending respects changes you made in Google. Receiving shows the previous values alongside any replacements
or removals. The next send removes or replaces unchanged details sent by the merge, including the combined
note. If you edited or relabelled those details in Google, Review asks first.
Taking a change to one number after undo leaves the other contact’s number pending removal from
the keeper’s Google contact. If Google relabels that number, **Keep mine** removes it immediately.
If you merge the contacts again or add the number back by hand, it belongs to the keeper again.
**Take Google’s changes** then applies a new label to that number.

If you recreated an inherited Google contact, the new contact stays with the person you kept. The next send asks what to
do about the restored person’s missing contact before creating anything for them.

A contact stays linked when its Google resource name changes. If several people share one Google contact,
Review asks whether to stop sending or create a separate contact. When ownership is unclear, My Network
pauses sends for everyone involved. Answer for each person who should give up the shared contact.
The next send keeps the remaining person linked. Review won’t offer to delete a contact used by an active person.
If you permanently delete the person who owns the shared Google link, Review removes their details but keeps
the other person’s open question or past Stop answer, even after you recreate their contact.
Sending stays paused on an open question until you choose to stop or create a separate contact.
While you decide and after you stop sending, the shared contact stays out of imports and the unlinked count
as long as Google can find it by either old resource name. If neither name leads to it, the renamed contact
may appear as unlinked. If Google restores the other contact under its original name, it counts as unlinked
and you can import it separately.
Choosing **Create again at the next send** or using **Send again** after stopping releases the shared contact
for import. The next send creates a separate contact.

If a linked contact disappears from Google, choose **Keep here and stop sending** or **Create again at the
next send**. Both keep the person here. Archiving, deleting or deselecting a person here stops sends and
leaves the Google contact in place.

Choose **Send again** in **Settings → Google Contacts** or on the person’s page to resume sending.
If Google still has the contact, the next send compares changes on both sides first,
and if the contact is missing, the next send creates a new Google contact.

Disconnect removes the local refresh token even if Google cannot revoke access. In that case remove access
in your Google Account. Backups include links and encrypted credentials. Restore clears unusable credentials
and asks you to reconnect if the master key differs. Restoring an older backup loses links made since that backup.
The next send creates those selected contacts again. If a create was interrupted, check Google before retrying
to avoid duplicates.

## AI card reading

| | |
|---|---|
| Providers | Google Gemini, Anthropic Claude, OpenAI, any OpenAI-compatible server (for example a local model server) |
| Defaults | `gemini-helium`, `claude-opus-5-5`, `gpt-6.2-sol`; Settings suggests others and can list the models your key can use |
| Sent per card | The card pictures, cropped to the card or, where no card outline was found, the whole photo (JPEG, at most 2048 px), and the text of QR codes found on them, with the reading instructions |
| Cost | One billed call per card, on your own account. A call that fails because of an outage or a rate limit is retried automatically; nothing is read until a provider is configured, and a reading that failed for good runs again only when you ask |
| Never sent | Your other contacts, notes, faces or anything else in the database |

Use the provider’s final API URL. AI requests reject redirects, including redirects on the same server.

Search and tag suggestions call the provider only when you request them. The plain-language search question sends
the question, today's date with the week, month and year around it, the names of your tags and the language for
its one-line explanation, and nothing about any contact. AI tag suggestions send one person's organizations,
departments, titles, addresses and other printed card text, the industry, function, region and expertise tags you
already use and those the person already carries; never their name, phone numbers, e-mail addresses or notes.

**Usage and limits.** Under Settings → AI card reading, the owner can limit monthly calls and total
input plus output tokens. Both limits start unlimited. Leave a field blank to clear it or set it to zero
to pause billed calls. The dashboard warns at 80% by default. Months follow `MYNETWORK_TIME_ZONE`.
Changes from another device update untouched fields. If **Apply limits** finds a change you haven’t
seen, nothing is saved. The form keeps your edits and shows the saved values beside the affected
fields. Choose **Apply mine over these** to save your edits or **Use the saved values** to discard them.

Card readings, AI searches, tag suggestions, key checks and evaluation cases count, including pending
and failed calls. Model listings are recorded separately and use no quota. Once either limit is reached,
new billed calls stop with `quota_exceeded` (HTTP 429). Cards stay editable drafts. Choose **Read again**
after raising the limit or after the monthly reset. Tokens are counted when the provider reports them,
so calls already in progress can take you over the token limit.

If the database is temporarily busy, the server retries saving the AI answer before retrying the reading.
Once the answer is saved, a failed duplicate check is retried separately without another AI call.
Choosing **Read again** during a reading queues one more reading after the current one finishes.

If a reading is queued or in progress when you confirm or archive a draft, it stops and the card shows **Unread**.
If it becomes a draft again, choose **Read again** to start a new reading.
Replacing or adjusting a photo or deleting the card also stops the current reading.
AI usage still counts a call already in progress and adds only the tokens the provider reports.

The usage ledger stores timestamps, provider, model, purpose, counts, token totals, outcome and error
code. It never stores prompts, images or answers. Backups include the ledger and limits.
An owner session or either token scope can read `GET /api/settings/ai/usage?month=YYYY-MM` (omit the
month for the current one). Only an owner session can `PUT /api/settings/ai/limits` with
`monthlyCalls`, `monthlyTokens` (nonnegative integers or `null`), `warningPercent` (1–100) and
`base` (the three values read from `usage.limits`). A stale base returns 409. Scripts can explicitly
send `base: null` to skip the check.

With Claude, the adapter turns on Anthropic's server-side refusal fallback (beta `server-side-fallback-2026-07-01`)
for the models that accept it: a request the model declines is re-run on the model Anthropic chooses for that case,
and that run is billed at the fallback model's rate.

**What was and was not tested.** Every adapter was built from the providers' documentation and is tested end to
end against a local mock server (`tools/mock-upstream`) that speaks each provider's wire format, including errors,
rate limits and malformed answers. No call to a real provider was made for this release, so reading accuracy on
real cards is not claimed here. Measure it on your own cards with
`mynetwork eval <folder>` (photos with matching `.expected.json` files; every case is a billed call).

## Faces

Face detection and recognition run on your server with two models from
[OpenCV Zoo](https://github.com/opencv/opencv_zoo): YuNet (MIT) and SFace (Apache-2.0). No picture leaves the
machine for this. The Docker image includes the models. Outside Docker, `MYNETWORK_FACE_MODELS=auto` (the
default there) downloads the two files (38.9 MB) once from GitHub at a pinned commit and checks their SHA-256;
`manual` uses files you place yourself (`mynetwork models fetch|status`) and `off` disables faces.

On a person’s page, choose **Not {name}** to undo a face confirmation and stop suggesting that person for that face.

When models change, the server rescans photos and printed portraits. Where face boxes overlap
closely, it updates faces in place and keeps your assignments and rejections, including rejections
for unassigned faces. Settings → Face recognition and `mynetwork models status` show how many
confirmed faces are current, pending or unmatched. Unmatched faces stay linked but are excluded
from matching. In Settings you can review their old crops and keep or remove each face without
deleting the photo or card.

When you adjust a card or the server turns it upright, the server moves confirmed face boxes to
the new crop and scans it again. With the same model, a strong resemblance can also identify a
confirmed portrait whose box shifted. If the crop cuts out the portrait, its saved thumbnail
stays linked to the person.

If you replace or adjust a card photo during a face scan, the server discards the old results.
When preparing a card again, it rescans changed crops and skips identical crops already scanned
with the current model.

Measured on 33 public-domain portraits of 13 people (all 528 pairs): at the cosine threshold 0.363 no pair of the
same person was missed (0 of 27) and 4 of 501 pairs of different people matched. These portraits are
few, historical and mostly black-and-white studio photos.

You can change both thresholds in Settings → Face recognition. By default, a similarity of 0.363 or higher
lists a candidate and can support other matching details. At 0.5 or higher, the face alone can trigger a
“same person?” question. Face detection requires both width and height to be at least 40 px.

A second set has 46 colour public-domain photos of 19 people from US federal sources (official portraits and
event photos, dated 1971 to 2021 where known; all 1,035 pairs). At 0.363 no same-person pair was missed (0 of 39)
and 1 of 996 different-person pairs matched. At 0.5, 7 of the 39 same-person pairs fell short and no
different-person pair matched. [`tools/face-eval/modern.json`](tools/face-eval/modern.json) pins each photo by
URL and SHA-256; the photos are not in the repository. Casual phone snapshots have not been measured.

Use [`npm run face-eval`](tools/face-eval/README.md) to measure any labelled photo set locally in the same way.

In Settings → Face recognition, choose **Measure on my contacts**, or run `mynetwork models calibrate`
(add `--json` for JSON). The server compares only confirmed faces on the current model, locally. Archived
people count and merged contacts count as the person kept. No images or face data go to an AI provider.

The report counts same-person pairs below each threshold (misses) and different-person pairs at or above
it (false matches). It includes all same-person pairs. Above 100,000 different-person pairs it keeps each
face’s closest match to another person plus 10,000 random pairs with a fixed seed, counting overlaps once.
This sample favors lookalikes. You can cancel the measurement in Settings.

Suggestions require at least five people with two or more confirmed faces each and 100 different-person
pairs. From 0.30 to 0.60, the prompt uses the lowest threshold with no measured false matches. The
candidate uses the highest threshold missing at most 5% of same-person pairs, capped at the prompt.
If either target is out of reach, there is no suggestion. The server saves the report when the job finishes.
Choose **Use suggested values** to change the thresholds.

## API and MCP

Create a token in Settings → API tokens or with `mynetwork token create <name> [--scope read|write]`. Tokens are
stored hashed. A read token cannot change anything. Write tokens can request another card reading.
Only the owner’s session can discard draft edits or view and answer Google review questions.
Review counts still include Google questions for both token scopes.

The [HTTP API reference](docs/api.md) lists every route and who can call it.

```sh
curl -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:8787/api/people?q=王"
```

MCP over HTTP at `/api/mcp` (the settings screen and `token create` print this block):

```json
{
  "mcpServers": {
    "my-network": {
      "type": "http",
      "url": "http://127.0.0.1:8787/api/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

For a local client over stdio: `mynetwork mcp --scope read` (in Docker:
`docker compose exec -T my-network mynetwork mcp --scope read`).

| Tool | Scope | What it does |
|---|---|---|
| `search_contacts` | read | Keywords in either script, tags, organization, paging |
| `get_contact` | read | A person with current and past roles, contacts, tags, notes, follow-up |
| `list_organizations`, `get_organization` | read | Organizations by keyword or kind, and their members |
| `list_tags` | read | Tags with categories and counts |
| `get_dashboard` | read | Counts, due and upcoming follow-ups, open questions |
| `get_google_sync_status` | read | Google connection, selection, last send and receive, pending import count and time, and conflict counts |
| `get_ai_usage` | read | Monthly AI usage by purpose and model, limits and 12 months of totals |
| `ask_contacts` | write | A plain-language question turned into filters (billed AI call) |
| `log_contact` | write | Record that you were in touch |
| `set_followup` | write | Set or clear the follow-up date and note |
| `append_note` | write | Add a dated paragraph to a person's note |
| `add_tags`, `remove_tags` | write | Add tags to (creating missing ones) or remove tags from the listed people |
| `merge_roles`, `undo_merge_roles` | write | Merge two roles of one contact or undo the merge |
| `create_contact` | write | Create a separate contact; never merges; duplicates become questions on the Review screen |

## Command line

```
mynetwork serve | setup | passphrase reset | token create|list|revoke | mcp
mynetwork google status [--json]
mynetwork google send
mynetwork google receive [--json]
mynetwork google send-again <person> [--json]
mynetwork export vcf|csv|google-csv|json [--query …] [--tag …] [--out file]
mynetwork import <file> [--encoding big5] [--apply] [--duplicates skip|new]
mynetwork scan-duplicates
mynetwork backup [--no-photos] | restore <file>
mynetwork ai usage [--month YYYY-MM] [--json]
mynetwork ai limits [--calls <n|clear>] [--tokens <n|clear>] [--warning <percent>] [--json]
mynetwork ai limits --clear
mynetwork eval <folder> | models status|fetch|calibrate [--json] | doctor [--check-ai]
```

`mynetwork <command> --help` describes every option. In Docker, prefix with `docker compose exec my-network`.
With SQLite, saving in the web app while `mynetwork import <file> --apply` is running may show a message that the database is busy and ask you to try again shortly.

## Configuration

`.env.example` lists these variables and their defaults.

| Variable | Default | Meaning |
|---|---|---|
| `MYNETWORK_BIND` | `127.0.0.1` | Compose host address |
| `MYNETWORK_HOST_PORT` | `8787` | Compose host port |
| `MYNETWORK_HOST` | `127.0.0.1` (`0.0.0.0` in Docker) | Server listen address |
| `MYNETWORK_PORT` | `8787` | Server port |
| `MYNETWORK_WEB_DIR` | `dist/web` if built, otherwise API only (`/app/dist/web` in Docker) | Built web client |
| `MYNETWORK_PUBLIC_URL` | unset | HTTPS origin for calendar links and the Google OAuth callback |
| `MYNETWORK_TIME_ZONE` | system time zone | IANA zone for dates, reminders and monthly AI quotas. The installer uses the host zone. |
| `MYNETWORK_MAX_UPLOAD_MB` | 25 | Ordinary upload limit per request in MiB (1–200) |
| `MYNETWORK_MAX_RESTORE_MB` | 4096 | Web backup upload limit in MiB for inspection and restore |
| `MYNETWORK_LOG_LEVEL` | `info` | Server log level |
| `MYNETWORK_DATA_PATH` | `./data` (installer uses `~/my-network-data`) | Host folder mounted at `/data` |
| `MYNETWORK_CONTAINER_USER` | `node` (UID 1000) | Compose user for data folder access |
| `MYNETWORK_DATA_DIR` | `./data` (`/data` in Docker) | SQLite, images and generated keys |
| `MYNETWORK_BACKEND` | `local` | Choose `local` or `supabase` |
| `MYNETWORK_MODEL_DIR` | `<data>/models` (`/opt/my-network/models` in Docker) | Face model directory |
| `MYNETWORK_FACE_MODELS` | `auto` (`manual` in Docker) | Face model download policy |
| `MYNETWORK_AI_PROVIDER` | unset | Set to `gemini`, `anthropic`, `openai` or `openai-compatible` to use only the AI connection settings below |
| `MYNETWORK_AI_MODEL` | unset | Model ID required for every provider |
| `MYNETWORK_AI_API_KEY` | unset | API key required for Gemini, Claude and OpenAI |
| `MYNETWORK_AI_BASE_URL` | unset | API base URL required for `openai-compatible` |
| `MYNETWORK_SUPABASE_URL` | unset | Project URL required for Supabase |
| `MYNETWORK_SUPABASE_SERVICE_KEY` | unset | Server-only service role key required for Supabase |
| `MYNETWORK_SUPABASE_DB_URL` | unset | Direct Postgres connection URL required for Supabase |
| `MYNETWORK_SUPABASE_SCHEMA` | `mynetwork` | Postgres schema |
| `MYNETWORK_SUPABASE_BUCKET` | `my-network` | Storage bucket for images |
| `MYNETWORK_SUPABASE_OWNER_EMAIL` | unset | On Supabase, enable Supabase Auth for this address only |
| `MYNETWORK_CONTAINER` | unset (`1` in Docker) | The official image sets this to `1` for proxy gateway detection |
| `MYNETWORK_TRUSTED_PROXIES` | `127.0.0.1,::1` plus default gateways in the official image | Comma-separated IPs or CIDRs trusted for forwarded headers. Replaces the defaults. An empty value trusts no proxies. |
| `MYNETWORK_MASTER_KEY` | unset | 32-byte key in base64. When unset, the server uses `master.key`. |
| `MYNETWORK_TEST_GOOGLE_ORIGIN` | unset | Tests only. Loopback URL for the Google emulator. |

Keys belong in `.env`, which is git-ignored. Stored AI and Google credentials are encrypted
(AES-256-GCM) with `MYNETWORK_MASTER_KEY` if set, or with `master.key` otherwise. The server and CLI check
the master key before opening or migrating the database. If the key cannot be read or has the wrong
length, startup stops with an error.

## Security

- One owner. With passphrase sign-in, the server prints a one-time setup code until a passphrase is set.
  It stores a scrypt hash (N = 2^17). With the Supabase backend and `MYNETWORK_SUPABASE_OWNER_EMAIL` set,
  sign in through Supabase Auth instead. There is no local passphrase setup.
  Sessions are HttpOnly cookies that expire after 30 days idle or 90 days at most.
- In 15 minutes, browsers without a valid device cookie share a limit of 100 failed sign-ins, with up to 5 per
  IP address. Each recognised browser has its own limit of 10, even when the shared limits are reached. Setup and
  sign-in issue a signed device cookie valid for 365 days. It survives sign-out and passphrase changes, grants no
  access on its own and is invalidated by `mynetwork passphrase reset`.
- Signing out returns all tabs to sign-in and clears unsaved edits, cached personal data and recent searches.
  Unsent captures stay on the device for upload after the next sign-in.
- If your session expires, sign in again in the same tab to continue editing, then press Save again.
  A late failure from the previous session won’t sign you out again. Face search keeps its results
  without uploading the photo again. Pending confirmations close, and temporary notifications
  resume for their remaining time. Reloading or closing the tab loses unsaved edits.
  The sign-in address omits search text and AI questions.
- API requests authenticated by session cookie require `Sec-Fetch-Site` to be `same-origin` or `none`,
  except for GET, HEAD and OPTIONS. This includes read-only POSTs and logout with a session cookie.
  If the header is absent, `Origin` must name a recognized host. This check skips bearer-token requests,
  setup and login.
- Downloads, printouts, stored images, calendar feeds, card details and candidates, the dashboard, storage
  statistics and the event stream reject GET and HEAD requests marked `cross-site` or `same-site`. This check allows direct
  navigation and requests without `Sec-Fetch-Site`.
- Every response has a Content Security Policy that blocks framing. PDFs use only this restriction so the browser viewer works.
- Changing the AI provider or server address removes its saved key unless you supply a replacement in the same save.
- The container runs as an unprivileged user, publishes on `127.0.0.1` by default, and stops cleanly on SIGTERM.
- Report a vulnerability privately through GitHub's security advisories for this repository.

## Accessibility

The web app aims at WCAG 2.2 AA. Playwright checks it on every push to main and every pull request, in Chromium on a
390 × 844 phone and a 1440 × 900 desktop, in Traditional Chinese and English (`test/e2e/a11y-*.spec.ts` and
`test/e2e/a11y2-*.spec.ts`):

- A skip link is the first Tab stop. Dialogs keep Tab inside, close on Escape and return focus to what opened them.
  Menus work with the arrow keys.
- Focus moves to the result or stays nearby instead of falling back to the top of the page. This covers Review answers
  and edits, removed contact rows, the capture steps and **Add another card**, import, backup and restore results, new
  API tokens, a wrong passphrase, Settings section links and moving to another page.
- On the phone, the field you are editing stays visible above the save bar and the bottom navigation.
- Measured contrast: text meets the WCAG minimum (4.5:1, or 3:1 for large text), placeholders reach 4.5:1, and the
  edges of fields, checkboxes, switches and selected segments reach 3:1. Screens reflow at 320 CSS px without sideways
  scrolling. WCAG text spacing cuts off no text on the checked screens, including phone headings, long organization
  names, the navigation labels and the sign-in and first-run pages, with a narrow and a wide fallback font (Noto Sans
  and DejaVu Sans).
- Status messages go into live regions that are on the page before the message arrives: notices, the upload queue and
  refused uploads, capture results, the offline banner and AI connection tests. Timed notices count down only while in view
  and pause while hovered or focused. Repeated upload deletion notices show a single count. An error notice with a
  recovery link or an action stays until you close it.
- Names match what you see, including the Review count in the navigation and both sides of a two-sided card. The page
  language and each language name carry the right `lang`, and every page has its own title. Form errors are tied to
  their fields, and the chosen AI model is announced in its list.
- Outline corners can be moved by tapping or with the arrow keys, not only by dragging. Reduced motion stops loading
  animations.

Not tested: real screen readers (VoiceOver, TalkBack, NVDA, JAWS), Firefox and Safari, forced colours, text-only zoom,
and the Supabase e-mail sign-in page.

## Performance

The [original benchmark](site/src/data/bench.json) ran at `c7f6ccb`. We reran the import suite after adding batch
writes. Both runs used synthetic data on an Intel Xeon Gold 6132 (56 logical CPUs), 499 GiB RAM, Linux x64,
Node 24.22.1 and local Postgres 17. Each cell shows median / p95 after 2 warm-ups and 10 timed runs
(3 timed runs for imports and backups).

Everyday screens, 5000 people (API time in-process, without network):

| | SQLite | Postgres |
|---|---:|---:|
| Contact list (`GET /api/people`) | 13.7 / 14.0 ms | 45.3 / 57.8 ms |
| Keyword search (`?q=林`) | 5.9 / 10.1 ms | 32.1 / 32.5 ms |
| Person page (`GET /api/people/:id`) | 1.3 / 1.8 ms | 8.3 / 21.0 ms |
| Overview (`GET /api/dashboard`) | 12.4 / 16.5 ms | 32.0 / 43.7 ms |

Cards, pictures and faces:

| | median / p95 |
|---|---:|
| Card photo: outline and perspective correction, 3000×2250 JPEG | 610 / 685 ms |
| New card to draft (upload → prepare → read → draft, AI mock answers at once), SQLite · Postgres | 497 / 549 ms · 594 / 632 ms |
| Face engine start | 184 / 225 ms |
| Face detection and embedding, 606×800 · 4096×3072 | 88 / 97 ms · 224 / 236 ms |
| Digital card SVG · PNG at 300 dpi · card sheet PDF | 4.9 / 9.7 ms · 53 / 62 ms · 275 / 326 ms |
| True-size scan sheet of 10 cards (PDF) | 205 / 230 ms |

Moving data, 5000 people:

| | SQLite | Postgres |
|---|---:|---:|
| Export vCard 3.0 | 365 / 370 ms | 1.3 / 1.4 s |
| Export Google CSV | 645 / 652 ms | 2.6 / 2.6 s |
| Backup ZIP with 50 cards | 1.9 / 1.9 s | 2.6 / 2.6 s |
| Restore that ZIP | 1.8 / 1.8 s | 8.8 / 9.0 s |

We measured vCard 3.0 imports with `npm run bench -- --suite import --people 1000,5000` and
`MYNETWORK_BENCH_PG_URL` set to the local test server. Each preview used an empty address book.
Each apply started from a fresh installation and created every contact as new, without photos.

| vCard 3.0 import | SQLite | Postgres |
|---|---:|---:|
| 1,000 contacts, preview | 0.125 / 0.126 s | 0.128 / 0.129 s |
| 1,000 contacts, apply | 0.300 / 0.334 s | 0.866 / 0.946 s |
| 5,000 contacts, preview | 0.414 / 0.439 s | 0.521 / 0.524 s |
| 5,000 contacts, apply | 1.323 / 1.418 s | 3.826 / 3.833 s |

A real AI provider adds its own reading time to a new card. A remote Supabase database adds network
round trips to every Postgres measurement.

### Event-loop delay during card processing

Run `node tools/bench/imaging-delay.ts` to repeat this comparison. Each fresh process normalizes, detects
and flattens a 3000×2250 JPEG once without warm-up, then ten more times in sequence. A 10 ms timer records
the longest delay beyond its scheduled interval in each phase. Values are medians of five runs per version
on two Intel Xeon Gold 6132 CPUs at 2.60 GHz (56 logical CPUs), Linux x64, Node 24.22.1.

| Measurement | OpenCV on main thread | OpenCV in worker |
|---|---:|---:|
| First card, peak delay | 256.9 ms | 20.0 ms |
| Next ten cards, peak delay | 142.7 ms | 40.2 ms |
| Next ten cards, total time | 6.75 s | 6.22 s |

## Development

```sh
npm ci
npm run typecheck && npm run lint && npm test     # strict TypeScript, Biome, Vitest
npm run test:e2e                                   # Playwright, phone 390×844 and desktop 1440×900
npm run bench                                      # the benchmark above
npm run showcase -- --out shots                    # seeded screenshots of every screen
```

- `MYNETWORK_TEST_PG_URL=postgres://…` runs the whole suite on Postgres in throwaway schemas;
  `MYNETWORK_TEST_ANY_ORDER=1` shuffles unordered query results to catch order assumptions.
- `node tools/mock-upstream/main.ts --port 4010` starts the local AI mock on its own.
- The face fixtures in `test/fixtures/faces` are public-domain portraits listed with their sources in
  `SOURCES.md`. The showcase blends three to five of them into each synthetic face and checks with the real model
  that every blend matches none of its sources.

CI runs the Supabase integration tests and the full suite on Supabase Postgres on every push to `main`
and every pull request. To run them locally with Docker, use the commands below. The stack's images take about
4.5 GB of disk space. The API and database ports listen only on `127.0.0.1`.

```sh
npm run test:supabase:up
eval "$(scripts/supabase-test.sh env)"    # Optional for running individual tests with Vitest
npm run test:supabase
npm run test:supabase:down
```

## Current limits

- Receiving covers linked people only. Use **Preview import** for unlinked Google contacts.
  Changes to names, organizations, titles, departments, addresses and notes are edited by hand.
- Import accepts up to 20,000 contacts per file. New contacts are saved in batches of up to 400. Merges and
  photos are processed individually. If the connection drops, the current batch finishes and earlier saves
  remain. Preview the file again to identify contacts already saved before retrying.
- Published tests use mock AI providers and public-domain portraits. They do not measure reading accuracy
  with real providers or face accuracy on casual phone snapshots.

## License

[MIT](LICENSE). The face models are distributed under their own licenses, in
[`third_party/opencv_zoo`](third_party/opencv_zoo).
