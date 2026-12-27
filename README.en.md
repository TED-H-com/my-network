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

Needs Docker with Compose v2.24 or newer.

```sh
git clone https://github.com/TED-H-com/my-network.git && cd my-network
scripts/install.sh            # builds the image, keeps data in ~/my-network-data, listens on 127.0.0.1:8787
# open http://127.0.0.1:8787, enter the one-time setup code the installer printed, choose a passphrase
```

`scripts/install.sh --help` lists the options (`--data`, `--bind`, `--port`, `--time-zone`, `--yes`). Without the
script: `cp .env.example .env`, create the data folder writable by UID 1000, `docker compose up -d --build`, and
read the setup code with `docker compose logs my-network`.

Without Docker (Node 22.18 or newer):

```sh
npm ci && npm run build
node dist/cli/main.js serve --data-dir ~/my-network-data    # prints the setup code on first start
```

PNG and PDF cards are set in the system's fonts: install Noto Sans CJK (`fonts-noto-cjk` on Debian or Ubuntu) so
Chinese and Japanese text does not turn into boxes. `node dist/cli/main.js doctor` checks for it.

The server listens on `127.0.0.1` only. To use it from your phone, put it behind HTTPS on a network you control,
for example `tailscale serve --bg 8787` on the host, and set `MYNETWORK_PUBLIC_URL` to that address so QR codes
and calendar links point to it.

The official Docker image trusts loopback and the container's IPv4 and IPv6 default gateways, detected at
startup. This lets a reverse proxy on the host forward client IPs in `X-Forwarded-For` so failed sign-ins
from unrecognised browsers count separately by IP. Outside the image, only loopback is trusted by default.
If an older `.env` sets `MYNETWORK_TRUSTED_PROXIES=127.0.0.1,::1`, remove that line and recreate the container
to enable detection. Run `docker compose exec my-network mynetwork doctor` to see the list and its source.
With `network_mode: host` the default gateway is your router, so set `MYNETWORK_TRUSTED_PROXIES=127.0.0.1,::1`
there; a proxy on the same host reaches the server over loopback.

**AI card reading is optional and off until you choose a provider** (Settings → AI card reading, or the
`MYNETWORK_AI_*` variables): an API key for Gemini, Claude or OpenAI, or the address of an OpenAI-compatible
server, which may not need a key. Without it, cards are still stored, cropped and searchable, QR codes are still
read, and you type the details yourself.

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
  If a shared tag or organization changes your contact while you edit, the editor keeps your draft and flags the conflict.
  Fields lock during a save and keep your draft if it fails. If a new contact’s save reply is lost,
  retry without changes in the same editor to open the saved contact. If you change the draft
  before retrying, the editor keeps your changes and links to the saved contact. Neither retry creates a duplicate.
- **Relationship.** Received date, occasion, introducer (free text or a linked person), personal notes, last
  contacted, next follow-up with a note; follow-ups due today and overdue on the dashboard, and a private calendar
  feed (ICS) your phone calendar can subscribe to.
- **Review.** Uncertain fields, likely duplicate people, face matches and AI tag suggestions, each one a
  question you answer. Undo applies only to the merge you were shown, even if the same records are merged again.
  In Review, choose **Scan all contacts for duplicates** or run `mynetwork scan-duplicates` to check active contacts in the background. The scan skips pairs you’ve answered and leaves new questions in Review, even if you cancel.
  The result shows when the scan finished.
  The server runs duplicate scans and face threshold measurements one at a time. It can still prepare new cards during either task.
  On a contact’s page, merge two roles manually to combine titles, contact details and card links. You can undo the merge until the roles change. Organizations stay separate.
- **Search.** Keywords across both scripts, phones, e-mails and notes; filters by tag, organization kind, dates,
  follow-up and face; an optional question in plain language that the AI turns into those same filters; find a
  person from a photo of their face. Traditional and Simplified Chinese match in either direction without
  changing the original text. Search keys are rebuilt automatically after an upgrade that changes how they
  are generated and after every restore.
- **Output.** Digital card per role in three templates (classic, modern, minimal), Chinese, English or both,
  as SVG, PNG (300 or 600 dpi) or a print sheet with crop marks, with a vCard QR code; when a role's details do
  not fit in one QR code, the code drops social links and fax first, then website and address, and finally keeps
  only name, current titles, one phone and one e-mail, or is left off (the printed card always shows everything).
  The same for your own profile under My card. A4 or Letter scan sheet of the cropped card photos (the original
  where there is no crop) at true size (90×54, 91×55, 88.9×50.8, 85×55 or 85.6×54 mm).
- **Exports and backup.** See [Exports](#exports-and-interoperability). Backups are ZIP files that restore into an
  empty installation on either backend.
- **API and MCP.** A REST API with read or write tokens, and an MCP server (HTTP and stdio) so AI assistants can
  share the same address book.
- **Private by default.** One owner, passphrase sign-in, no accounts, no telemetry. Nothing leaves the machine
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

**Photos.** Each card side keeps three pictures: the *original*, upright with the EXIF orientation applied, all
metadata removed (including the GPS position phones embed), at most 4096 px on the longest side, JPEG quality 90;
the *crop*, the card alone after perspective correction (the whole photo when no outline is found, until you set the corners yourself), JPEG quality 90; and a 480 px WebP *thumbnail*. Face
photos are stored the same way. Identical pictures are stored once.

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
Each card respects the server’s retry time, even after a reload. Without a retry time, temporary failures
retry at increasing intervals. If the monthly quota runs out, choose **Retry** when quota is available again.
If the server refuses a photo, replace it in the queue to retry with the other photos and meeting details intact.

If the server received a card but its reply was lost, retrying cannot recreate a card you deleted.
The queue removes that entry and tells you. The server and backups retain only the capture key and time
for this check.

**Capacity.** There is no built-in limit on the number of people or cards. One person holds up to 100 roles,
a role up to 50 titles and 500 cards, and one card reading keeps up to 20 roles. Uploads are limited to 25 MiB per request
(`MYNETWORK_MAX_UPLOAD_MB`, 1–200). See [Performance](#performance) for current import timings and the
[original benchmark report](site/src/data/bench.json) for the full suite.

**Backups.** The Export & backup screen, or `mynetwork backup [--no-photos]`. A backup holds every record and, unless you
leave them out, every picture; it never holds the passphrase, sessions, the private calendar link or the master
key. It does hold your API tokens (as hashes), so after restoring an older backup, check Settings → API tokens and
revoke the ones you no longer use. `mynetwork restore` inspects an archive and restores it into an empty
installation, which is also how you move between SQLite and Supabase.
The web app inspects one upload at a time and keeps only the last successful inspection for up to 30 minutes.

`MYNETWORK_MAX_RESTORE_MB` caps web uploads (default 4096 MiB). Before extracting any files, the web app and CLI
check the combined size of all ZIP entries. The uncompressed total must fit within four times the upload limit
(16 GiB by default) and 100 times the combined compressed size. The first limit bounds the work for large archives
while allowing room for compressed records. The second also limits how far a small ZIP can expand.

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
| ZIP backup | Everything, optionally without pictures | Restore and moving between backends |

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
[expires after 7 days](https://developers.google.com/identity/protocols/oauth2). Daily sends stop and Settings
asks you to reconnect. Publishing the app (**In production**) avoids that limit. An
[unverified app](https://support.google.com/cloud/answer/7454865) can have up to 100 new users and may show
a warning you can accept for your own app. For your account alone,
[Personal mode](https://console.cloud.google.com/auth/overview/personal) skips verification and the warning.

Choose **Receive now** or run `mynetwork google receive [--json]`. Every incoming change to a linked
person waits in **Review**. The unlinked count and date come from the last successful full read.
Unlinked Google contacts are never imported automatically.
Google may take several minutes to show recent changes. After the first full read, only changes are requested.
The sync token expires seven days after a full read. My Network then reads all contacts again and reuses
open questions.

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
and clears pending creates and the sync token. The original Google contacts stay in place. The next send creates all selected
contacts in the new account.

Google receives all Google CSV fields for the people you select, including bilingual names, readings, nicknames,
organization, department, titles, current numbers with extensions, emails, verbatim addresses, websites, all
labels and notes (including other roles, accounts and follow-ups). No other records, photos, scans or private
vCard metadata are sent. The first send creates new contacts even if you imported a CSV earlier. Later sends
update only entries edited here and keep entries added in Google. Changing the export language updates
only entries that still match what My Network sent. It leaves Google edits and versions you kept alone.

My Network writes given, middle and family names, phonetic family name, prefix and suffix, the nickname value,
and the primary organization’s name, department and title. It writes type and value for phones, email and URLs,
type, formatted address and street for addresses, and the notes value as plain text. It keeps other Google
details, including extra organizations and additional properties on matching contact values. When a name
changes, Google rebuilds the full name from its parts.

As long as the organization name matches, My Network sends only the parts you change here and keeps Google’s
other edits. When you change jobs, it puts the new organization first and automatically removes the old one
only if Google still has it as agreed, with no added details. If Google already lists an organization with
the new name once, Review asks which version to keep instead of adding a second one.

My Network stores a marker on each Google label it manages. If a label already has a tag’s name, My Network
adopts it and adds the marker. On the next send, renaming a tag renames its label. Deleting or merging a tag
removes the old label from linked contacts and a merge applies the remaining tag’s label. Empty labels stay
in Google. My Network maintains My Contacts membership and keeps stars and unmarked labels.

When edits conflict, Review shows what **Send mine** would change. **Keep Google’s** remembers your choice
until you edit that entry here again. **Decide later** keeps
the question open and skips the person on subsequent sends. Matching edits need no decision.

After you merge two people linked to different Google contacts, the next send asks in Review whether to delete
the extra contact in Google or keep it. Nothing is deleted unless you confirm deletion.

A contact stays linked when its Google resource name changes. If several people share one Google contact,
Review asks whether to stop sending or create a separate contact. When ownership is unclear, My Network
pauses sends for everyone involved. Answer for each person who should give up the shared contact.
The next send keeps the remaining person linked. Review won’t offer to delete a contact used by an active person.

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

Card readings, AI searches, tag suggestions, key checks and evaluation cases count, including pending
and failed calls. Model listings are recorded separately and use no quota. Once either limit is reached,
new billed calls stop with `quota_exceeded` (HTTP 429). Cards stay editable drafts. Choose **Read again**
after raising the limit or after the monthly reset. Tokens are counted when the provider reports them,
so calls already in progress can take you over the token limit.

If the database is temporarily busy, the server retries saving the AI answer before retrying the reading.
Once the answer is saved, a failed duplicate check is retried separately without another AI call.
Choosing **Read again** during a reading queues one more reading after the current one finishes.

Replacing or adjusting a photo, deleting the card or confirming it during a reading stops that reading,
but AI usage still counts a call already in progress and adds only the tokens the provider reports.

The usage ledger stores timestamps, provider, model, purpose, counts, token totals, outcome and error
code. It never stores prompts, images or answers. Backups include the ledger and limits.
An owner session or either token scope can read `GET /api/settings/ai/usage?month=YYYY-MM` (omit the
month for the current one). Only an owner session can `PUT /api/settings/ai/limits` with
`monthlyCalls`, `monthlyTokens` (integer or `null`) and `warningPercent` (1–100).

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
same person was missed (0 of 27) and 4 of 501 pairs of different people matched. Because of that false-match rate a
face alone opens a "same person?" question only from 0.5; between 0.363 and 0.5 it supports a match other details
already suggest and is offered wherever you are looking. Faces narrower than 40 px are not used. These portraits are
few, historical and mostly black-and-white studio photos.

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
If either target is out of reach, there is no suggestion. Only **Use suggested values** applies the result.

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
| `get_google_sync_status` | read | Google connection, selection, last send and receive, and conflict counts |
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

`.env.example` documents every variable with its default. The ones you are most likely to set:

| Variable | Default | Meaning |
|---|---|---|
| `MYNETWORK_DATA_PATH` | `./data` (installer: `~/my-network-data`) | Host folder mounted at `/data` |
| `MYNETWORK_BIND`, `MYNETWORK_HOST_PORT` | `127.0.0.1`, `8787` | Where Compose publishes the port |
| `MYNETWORK_PUBLIC_URL` | unset | Public origin for QR codes, calendar links and the Google OAuth callback |
| `MYNETWORK_TIME_ZONE` | the host's (installer) | Day boundaries for received dates and reminders, monthly AI quotas |
| `MYNETWORK_AI_PROVIDER`, `_MODEL`, `_API_KEY`, `_BASE_URL` | unset | Fix the AI settings from the environment (the settings screen then shows them read-only) |
| `MYNETWORK_BACKEND` | `local` | `supabase` with `MYNETWORK_SUPABASE_URL`, `_SERVICE_KEY`, `_DB_URL` (and optionally `_OWNER_EMAIL` for Supabase Auth sign-in) |
| `MYNETWORK_FACE_MODELS` | `manual` in Docker, `auto` otherwise | Face model download policy |
| `MYNETWORK_TRUSTED_PROXIES` | `127.0.0.1,::1` plus default gateways in the official image | Comma-separated IPs or CIDRs trusted for forwarded headers. Replaces the defaults. An empty value trusts no proxies. |

Keys belong in `.env`, which is git-ignored. Stored AI and Google credentials are encrypted
(AES-256-GCM) with `MYNETWORK_MASTER_KEY` if set, or with `master.key` otherwise. The server and CLI check
the master key before opening or migrating the database. If the key cannot be read or has the wrong
length, startup stops with an error.

## Security

- One owner. The first start prints a one-time setup code; the passphrase is hashed with scrypt (N = 2^17).
  Sessions are HttpOnly cookies that expire after 30 days idle or 90 days at most.
- In 15 minutes, browsers without a valid device cookie share a limit of 100 failed sign-ins, with up to 5 per
  IP address. Each recognised browser has its own limit of 10, even when the shared limits are reached. Setup and
  sign-in issue a signed device cookie valid for 365 days. It survives sign-out and passphrase changes, grants no
  access on its own and is invalidated by `mynetwork passphrase reset`.
- Sign-out clears cached personal data and recent searches. Unsent captures stay on the device for upload after the next sign-in.
- Cross-site requests are refused (Fetch Metadata and Origin checks). Every response has a Content Security Policy that blocks framing. PDFs use only this restriction so the browser viewer works.
- Changing the AI provider or server address removes its saved key unless you supply a replacement in the same save.
- The container runs as an unprivileged user, publishes on `127.0.0.1` by default, and stops cleanly on SIGTERM.
- Report a vulnerability privately through GitHub's security advisories for this repository.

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

## Limits in v0.1.0

- Import accepts up to 20,000 contacts per file. New contacts are saved in batches of up to 400. Merges and
  photos are processed individually. If the connection drops, the current batch finishes and earlier saves
  remain. Preview the file again to identify contacts already saved before retrying.
- Reading accuracy with real providers and face accuracy on casual phone snapshots have not been measured (see above).

## License

[MIT](LICENSE). The face models are distributed under their own licenses, in
[`third_party/opencv_zoo`](third_party/opencv_zoo).
