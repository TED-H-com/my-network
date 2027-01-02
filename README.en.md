# My Network 我的人脈

[![CI](https://github.com/TED-H-com/my-network/actions/workflows/ci.yml/badge.svg)](https://github.com/TED-H-com/my-network/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/TED-H-com/my-network)](https://github.com/TED-H-com/my-network/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Scan a card in your browser without creating an account.** Keep multiple roles for each person, with names, organizations, titles and addresses in Chinese and English side by side.

[Open contacts](https://ted-h-com.github.io/my-network/?lang=en#app) · [Desktop downloads](https://ted-h-com.github.io/my-network/?lang=en#download) · [AI Skills](skills/README.en.md) · [Self-host](#quickstart) · [繁體中文](README.md) · [Latest release v0.3.0](https://github.com/TED-H-com/my-network/releases/tag/v0.3.0)

| Edition | First use | Data location |
|---|---|---|
| [Web](https://ted-h-com.github.io/my-network/?lang=en#app) | Take a photo or select an image, check the recognized text and QR data, then save or download a .vcf. Wait for the offline readiness message before disconnecting. | IndexedDB in this browser. No account or card uploads. |
| [Desktop](desktop/README.md) | Install on Windows x64, macOS Apple silicon or Linux x64 and choose a passphrase. No Docker or address to enter. | Local SQLite and files, with face matching, batch review, printing and full ZIP backups. |
| [AI Skills](skills/README.en.md) | Convert with card-to-vcf or use my-network with a desktop or server MCP connection. | Your AI assistant may send photos or tool results to its provider. |
| [Self-hosted](#quickstart) | Run your own server for access from multiple devices. | Your SQLite and files, or your own Supabase project. |

The Web app downloads static files and recognition models on first use. The host sees ordinary site requests. Photos, recognized text and notes are processed in the browser. Browser data and .jsonl backups are unencrypted. Other pages on the same origin can access browser storage. Use a private device, back up regularly and export before moving or clearing site data. Restore only adds missing IDs. Browsers, home screen installs and Desktop do not automatically sync. Web backups work only in Web. Public .vcf files contain one card per role, excluding photos and private notes. For Desktop and Server, use the private vCard 4.0 transfer in Data and export options. It keeps one person’s roles and private notes together, without photos.

Desktop builds lack publisher certificates and the macOS app is not notarized. Your OS may block installation. See [installation and verification](desktop/README.md). The full feature and server guide below describes the desktop core and self-hosted edition. Read [Before upgrading](#before-upgrading) first.

<p>
<img src="docs/screenshots/person-390-en.webp" width="200" alt="A person with three roles in three organizations">
<img src="docs/screenshots/digital-card-390-en.webp" width="200" alt="Digital card of one role with a vCard QR code">
<img src="docs/screenshots/cards-390-en.webp" width="200" alt="Card wall with automatically cropped cards">
</p>

<img src="docs/screenshots/people-1440-en.webp" width="820" alt="Contact list with the selected person beside it">

The screenshots use fictional people and organizations created through the API by
`npm run showcase -- --out shots`. The portraits are synthetic composites (see [Development](#development)).

## Why

Card scanner apps photograph the front and back, run OCR and give you one note field and a category. Address
books keep one company and one title per person and push everything else into notes; typed into Google Contacts,
a Chinese address comes back as an odd English one. Tools on the market either read Chinese poorly or cannot keep several
titles, and above all cannot keep Chinese and English at the same time.

My Network is built around the opposite assumptions:

| Problem | What My Network does |
|---|---|
| One company and title per contact | A person has many **roles** (up to 100). Each role has an organization, a department, current and past titles, its own phones, e-mails and addresses, and the cards it came from. |
| Chinese or English, not both | Every name, organization, department, title and address has a **local-script** and a **Latin-script** field. The AI is told to copy each as printed and never to translate or romanize. Exports use family and given names only when you entered or imported both and they match the full name. Otherwise, or when both scripts share one field, the name stays whole. Google CSV puts the whole name in `First Name` and leaves `Last Name` blank in these cases. |
| Guessing OCR | The app asks the AI to flag uncertain fields and leave unreadable values blank. The server decodes QR codes locally and can use the data to fill gaps and check readings. [Card reading](#ai-card-reading) sends the decoded data with the pictures. |
| Duplicates merged behind your back | Likely matches for a new card go to **Review**. You decide whether to merge. The app logs contact edits and merges. You can undo eligible merges. |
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
site/         project site, local Web app (IndexedDB) and digital card designer
desktop/      Electron launcher and native packaging
skills/       AI skills for contact exports and My Network MCP
test/         fixtures, integration helpers, Playwright end-to-end tests
```

## Before upgrading

When upgrading from v0.1.0 to the current `main`, the server migrates the database from `0001` to `0015`
on first startup. v0.2.0 already uses `0015`. Pending card readings can resume and incur charges.
If you already have a passphrase, keep using it.

1. Let background work finish and pause edits. In **Export & backup**, download a ZIP with photos
   and check for missing pictures. The archive is unencrypted and excludes sign-in secrets and the master key.
2. Stop the old server. Keep the old software version, `.env` and a full copy of the data directory.
   For Supabase, also save matching copies of Postgres and the Storage files. Keep `master.key` or
   your configured `MYNETWORK_MASTER_KEY` private and available.
3. Test the upgrade on an isolated copy with no connections to production data, storage or external services.
   Check contact counts, photos and drafts. For the actual upgrade, keep the original data location
   and master key. Make sure the old server has stopped before starting the new one.

If you used the installer to build from source, check that the original checkout has no uncommitted
changes and that `MYNETWORK_DATA_PATH` in `.env` points to the original data directory. After the
steps above, run these commands in that checkout to build the latest commit on `main`. Record the
short commit ID so you can identify the build later.

```sh
git fetch origin main && git switch --detach FETCH_HEAD
git rev-parse --short HEAD
docker compose up -d --build --wait my-network
docker compose exec my-network mynetwork --version
```

The v0.3.0 release reports `0.3.0` for `--version`.
Reload the web app, sign in and check your data again.
If you maintain an HTTP API client, review the [client upgrade notes](docs/api.md).

To roll back, stop the new server, preserve the upgraded data and start the old version on a separate
copy of the pre-upgrade installation. That copy excludes later edits. For a ZIP restore into an empty
installation, see [Where your data lives](#where-your-data-lives).

## Quickstart

Already have data? Read [Before upgrading](#before-upgrading) first. These steps are for a fresh installation.

You need Git and Docker with Compose v2.24 or newer. These steps build the latest source on `main`
and use the default passphrase sign-in.

```sh
git clone --branch main https://github.com/TED-H-com/my-network.git && cd my-network
scripts/install.sh            # builds the image, keeps data in ~/my-network-data, listens on 127.0.0.1:8787
# open the private setup link printed in the terminal and choose a passphrase
```

**On this computer.** Open the private link and enter a passphrase of at least 10 characters once
to finish setup and sign in. If you cannot open the link, visit `http://127.0.0.1:8787` and enter
the terminal’s one-time code and your new passphrase manually. The link and QR code both contain the
setup code. Keep them private, including in screenshots. The app removes the code from the address bar
after reading it. If you reload before finishing, reopen the link or enter the code manually.
After a server restart, use the latest code.

**On a phone.** The default `127.0.0.1` address works only on the host computer and produces no QR code.
If your phone can already reach the app through a trusted HTTPS reverse proxy, use
`scripts/install.sh --setup-origin https://cards.example.net` in the second step. Substitute your own
origin (scheme, host and optional port), then scan the terminal QR code. This option changes only the
link and QR code printed for this run. It leaves network access and `.env` unchanged.
Alternatively, `--bind` with the host’s specific LAN IP exposes the service on that network.
Direct connections use unencrypted HTTP. Use only a trusted network. With a wildcard bind
(`0.0.0.0` or `::`), the link defaults to loopback. Use `--setup-origin` for an address your phone can reach.

Run `scripts/install.sh --help` for options. Use `--yes` to skip the build prompt. The data path
(`--data`) cannot contain colons or control characters. Use `--bind` for an IPv4 or IPv6 address and
`--port` for a host port from 1 to 65535. On first install, `--time-zone` overrides the detected host zone.
With an existing `.env`, only `--data`, `--bind` and `--port` override settings for one run. The installer
rejects `--time-zone`. Edit `MYNETWORK_TIME_ZONE` in `.env` and recreate the container with
`docker compose up -d --force-recreate my-network`.

To install manually, run `cp .env.example .env` and create the data folder. Give UID 1000 write access
or set `MYNETWORK_CONTAINER_USER` in `.env` to a non-root UID:GID that can write to the folder.
Run `docker compose up -d --build`. For passphrase sign-in, read the latest setup code with
`docker compose logs my-network`. The container logs show only the code. Enter it manually or run
`docker compose exec my-network mynetwork setup-link http://127.0.0.1:8787` and enter the code
at the prompt to generate a private link. Substitute your actual address and port if different.

**Optional v0.3.0 release image.** GitHub Container Registry provides images for Linux amd64 and arm64.
Use the one-time code from the container logs or generate a private link with `setup-link` as described above. To use that release, prepare `.env` and the data
directory as above, then create `compose.override.yaml` next to `compose.yaml`.

```yaml
services:
  my-network:
    image: ghcr.io/ted-h-com/my-network:0.3.0
```

For the prebuilt image, skip the installer and local build. Run these commands.

```sh
docker compose pull my-network
docker compose up -d --no-build --wait my-network
docker compose logs my-network
```

**Node 22.18 or newer.** Use the `git clone` command above to get `main`, skip the Docker steps
and run these commands in the project directory.

```sh
npm ci && npm run build
node dist/cli/main.js serve --data-dir ~/my-network-data    # prints a private link and code for first-time setup
```

For this installation, replace `mynetwork` with `node dist/cli/main.js` and add `--data-dir ~/my-network-data`
to commands that use installation data, or run `export MYNETWORK_DATA_DIR="$HOME/my-network-data"` once per shell.
For example, `node dist/cli/main.js doctor --data-dir ~/my-network-data` checks for printing fonts.
Install Noto Sans CJK (`fonts-noto-cjk` on Debian or Ubuntu) for Chinese and Japanese in PNGs and PDFs.

Node listens on `127.0.0.1` by default. Compose publishes on that same host address by default,
while the server inside the container listens on `0.0.0.0:8787`. Change the host port with `MYNETWORK_HOST_PORT`.
For phone access, use HTTPS on a network you control, for example `tailscale serve --bg 8787` on the host.
Set `MYNETWORK_PUBLIC_URL` to that HTTPS origin for stable calendar links and the Google OAuth callback.
Digital-card QR codes contain the role’s vCard data directly.

The official Docker image trusts loopback and the container's IPv4 and IPv6 default gateways, detected at
startup. This lets a reverse proxy on the host forward client IPs in `X-Forwarded-For` so failed sign-ins
from unrecognised browsers count separately by IP. Outside the image, only loopback is trusted by default.
If an older `.env` sets `MYNETWORK_TRUSTED_PROXIES=127.0.0.1,::1`, remove that line and recreate the container
to enable detection. Run `docker compose exec my-network mynetwork doctor` to see the list and its source.
With `network_mode: host` the default gateway is your router, so set `MYNETWORK_TRUSTED_PROXIES=127.0.0.1,::1`
there; a proxy on the same host reaches the server over loopback.

In **Settings → Language & region**, choose this browser’s interface language separately from the installation’s
export and calendar language (default `zh-TW`) and default phone region (`TW`). Without a saved choice,
English browser locales get English and all others get Traditional Chinese.
Turn on **Show phone numbers of my region in local form** (off by default) to see valid `+` or `00` numbers
from that region in local format on contacts and roles and as hints in card drafts, without changing saved values or exports.

**On-device text recognition needs no API key.** Open a desktop or self-hosted draft, select **Read text on this device**, check the original text and choose which fields to fill. The browser reads the images from your installation and runs Tesseract locally. Vertical print, glare and mixed scripts can affect accuracy.

**AI card reading is optional.** In Settings → AI card reading, choose a provider and model. Gemini, Claude
and OpenAI require an API key. For an OpenAI-compatible server, enter its base URL and model ID.
The key is optional if the server allows it. For environment setup, set `MYNETWORK_AI_PROVIDER`,
`MYNETWORK_AI_MODEL` and the required key or URL. Setting the provider makes the app use only the
AI connection settings from the environment. They appear read-only in Settings. Without AI, you can
still store and crop cards, read QR codes, run local OCR and enter details yourself. Card search works on saved
fields, including unlinked drafts. It does not read text from photos.

**Editing settings on two devices.** The export and calendar language, default phone region, local number display, AI connection,
face thresholds (including suggestions) and Google Contacts selection and schedule follow changes on other
devices in fields you have not edited. Selecting the same Google Contacts tags in a different order
does not count as a change. If a save finds a change you have not seen, the form keeps your edits
and shows the saved values. Review them, then choose **Apply mine over these** or **Use the saved values**.
[API clients](docs/api.md#settings) must include the original values in `base` or send `base: null` to overwrite them.

## Features

- **Capture.** Photograph or upload the front. The back, portrait and meeting details are optional.
  Choose several files, drop them or paste images to review a batch. Each image becomes a separate card with only a front.
  Remove any you do not want and optionally set the occasion and date received for all of them.
  **Shoot several cards** keeps the camera open and creates a separate card with only a front for each shot.
  Each photo enters the browser’s upload queue before you can take the next one.
  Browsers allow this camera access only over HTTPS or on localhost.
  We tested only with the synthetic camera in Chromium, so behaviour on real phones (iOS Safari and Android Chrome) remains to be confirmed.
  **Add another card** carries over only the occasion and date you saved. You can clear both together.
  Skipping meeting details carries nothing over. The app asks before you leave with photos still outside the queue.
  Up to 200 captures can wait in one browser across all tabs.
  The app tries to detect and crop the card, rotate it upright and correct the perspective automatically.
  It keeps the original alongside the crop. You can adjust all four corners. Use the arrow keys to move
  a corner 1 pixel at a time or hold Shift for 10. You can reset a side to the whole photo with no rotation
  or undo its last outline change. Enhanced view adjusts contrast and sharpness without saving the result.
  After loading the signed-in app online, you can open
  **Add card** for the first time offline. Photos and meeting details stay in this browser until the server confirms the upload.
- **Optional inputs.** [Import a 名片快手 backup or send photos through LINE](#optional-inputs-名片快手-backups-and-line).
- **Reading.** Each attempt sends the front and, if available, the back together to Gemini, Claude, OpenAI or an
  OpenAI-compatible server. The AI is asked to copy Traditional and Simplified Chinese, English and Japanese
  as printed. The server normalizes the text and checks it against locally decoded QR codes (vCard, MECARD,
  URL, LINE, WeChat). It can fill gaps or replace a reading and flag the discrepancy. When a vCard QR code has no formatted name, the draft puts
  Chinese, Japanese and Korean family names first. It keeps distinct extensions on the same phone number.
  If you upload a digital card PNG back into the app and rely only on the QR code, a single vCard
  `FN` combining Chinese and Latin text without separate name fields can leave both name fields blank.
  The original QR text is available on the card. Enter the names separately before confirming.
  If a plain-text QR code has more than about 500 characters, you can still see it on the card.
  The app omits its entire decoded text from local draft filling and AI readings, including comparisons.
  The photos still go to the provider. The limit applies before trimming and excludes vCards and URLs.
  Each role has a labelled tax ID (統一編號) field, and numbers that fail the tax authority’s published check are kept and marked for confirmation.
  Phone labels have quick choices, and you can add other printed text to the card’s note.
  If the AI reading arrives after you edit the draft, you can select which empty fields to fill, including each script separately.
  New contact details and roles are offered as separate entries, and saving the draft keeps your choices.
  Check the marked fields against the card. Saving or resetting a draft leaves no change log entry.
  If the saved draft, meeting details, pictures or stored reading change after review, the web app stops confirmation or reset and keeps your unsaved edits on screen.
  Copy any edits you need before loading the latest version. Check the card and preview it again before confirming.
  **Replace the edited draft with the new reading** applies only to the draft you reviewed. If another device changed it, reload the card and review the changes before trying again.
  If you save a correction or reset the draft while the reading waits or runs, the app keeps your choice and stores the new reading separately.
  In **Cards**, turn on **Compare with a new reading**, choose 1–6 saved cards and select **Start comparison**.
  You can also start a comparison through the API. Each card counts as one reading. Results stay at the comparison URL for 24 hours.
  Review the saved and newly read values side by side. For each card, check the differences you want and choose **Apply selected**.
  Until then, nothing changes. **Undo last apply** restores that card’s previous values while the page stays open, provided they have not changed again.
  In **Cards**, filter by status or queue waiting readings, including earlier failures if needed.
  Open a card from the list and use **Previous card** or **Next card** to follow the filtered list in order.
  While that list has another card, a card you confirm stays open so that you can continue with the next one;
  confirming the last card of the list opens the contact’s page.
  Unlink confirmed faces on the back before deleting that side. When matching roles, choose **Card is newer**,
  **Card is older** or **Keep all**. Detaching a card returns it to drafts and can remove a contact created solely from it.
- **Search cards.** In **Cards**, search by name, organization, department, title, contact details or labels,
  other printed text, note, occasion or introducer text. This includes drafts without a contact.
  Combine a status with up to about 200 characters of keywords. Spaces at either end do not count. Separate terms with spaces to require all of them.
  Previous, Next and Back keep the filters. The query stays in the URL and goes only to your server.
  The app keeps no recent searches for cards.
- **People and roles.** In **Contacts**, change the sort order, filter archived contacts or your own profile
  and select up to 5,000 people for export. You can also merge contacts manually, archive them or restore them.
  Sort Contacts or Organizations by name and use **Jump to** to reach a group. The first character of the full name
  as written determines the group, in order of stroke count, A–Z, then **Other**. No surname is inferred.
  Stroke counts come from the Unicode Unihan database and may differ from Taiwan’s standard forms for a few characters.
  In Contacts, **Recently added** puts the newest contacts first, even after you edit older ones.
  Enter a reading and nickname, choose a primary role and record current and former roles with dates.
  Each person can have 100 roles with up to 50 current and past titles each. Choose from 15 contact types
  and mark details as primary or retired. Each person and each role can hold 100 details independently.
  In the editor, use **Move contact detail** to move an entry between personal details and roles, then save.
  Open email links, call a number or send an SMS to a mobile number. Opening an address sends it to Google Maps.
  Every phone number and every retired detail has a Copy button. Fax numbers and retired details cannot be
  dialed from the page. A number that is not valid for its country is called as printed, including a leading
  `+`, and one written with letters or other symbols has no call link.
  You can dial an extension manually or ask your phone to pause and then dial the extension digits.
  Support for the pause and extension depends on the phone’s dialer. We have not verified it on devices.
  In **My card**, edit your own current and former roles.
  On desktop, the contact shown beside the list stays in place when rows reorder. Changing the search or
  filters, or losing that contact from the results, selects the first match again.
  In **Contacts**, **Export selection** saves the contacts you checked. You can also select archived contacts or your own profile when the filters show them.
  If any were deleted, merged or no longer match the filters, you will see how many were left out after the download.
  If a save finishes after you leave the editor, a notification links to the saved record and keeps your current screen open.
  If a shared tag or organization changes your contact while you edit, the editor keeps your draft and flags the conflict.
  Fields lock during a save and keep your draft if it fails. If a new contact’s save reply is lost,
  retry without changes in the same editor to open the saved contact. If you change the draft
  before retrying, the editor keeps your changes and links to the saved contact. Neither retry creates a duplicate.
- **Organizations and tags.** Browse organizations by kind (Company, Association, Guild, Foundation, Academic,
  Government, Nonprofit or Other), see current and past members, edit websites and notes, merge organizations,
  undo merges or delete unused organizations. Tags have six categories
  (Industry, Function, Region, Expertise, Relationship and Custom). Adding a tag fails for the whole request
  if it would leave anyone with more than 200 tags. This includes bulk adds, MCP `add_tags`, accepted AI
  suggestions and card confirmations. Card preview flags the limit before you confirm.
  If a restored contact already has more than 200 tags, you can edit the contact and keep or remove tags.
  The editor shows how many to remove before you can add another.
  If a tag you selected changes before you save, the contact editor shows its current name and category
  or removes it if it is gone. Your other edits stay in the draft. Review the changes and save again.
  Typing a name uses the matching tag in that category or creates one.
  In **Tags**, name a new tag and choose its category. You can also rename, recategorize or combine tags.
  In **Contacts**, edit tags for up to 500 people or request AI suggestions for up to 200 at once.
  Review up to six suggestions per person. **Tags** lists up to 50 failures and lets you clear the list.
  On the Tags screen, a rename or category change elsewhere leaves your draft beside the saved version.
  Load that version or overwrite it with your draft. If the tag disappears, you can save the draft as a new tag.
- **Relationship.** Record the date you received a card, occasion, introducer (text or a linked person), personal notes,
  last contact and next follow-up with a note. When adding a card or viewing its details, you can link the introducer
  to a contact or unlink them without changing the text. If the contact no longer exists when the upload arrives,
  the server saves the card with the introducer text and no link.
  **Overview** shows reminders overdue or due today, those coming up
  in the next 14 days, recent contacts and drafts. Each list shows up to six items. **Contacted today** logs
  the contact and completes the reminder if its date and note still match.
  On a contact’s page, you can draft a follow-up email from saved facts, then open it in your mail app or copy it.
  The draft mentions a meeting only when you choose an occasion from a card.
  My Network never sends email or saves the letter. **Copy message** and **Open in mail app** start saving
  a nonblank signature even if the handoff fails. Copying the subject alone does not save a signature.
  The server keeps the five most recent distinct signatures. Backups include them and read tokens can see them.
  If the history is unreadable, it stays in place and blocks new saves. In the letter editor, confirm
  **Clear saved signatures** to remove the server history. The signature in the draft stays.
  AI wording is off by default, and each confirmed request sends only the current subject, message and letter language to your configured provider and counts as one AI call.
  In **Settings → Follow-up calendar**, copy the private ICS link when it appears. You can replace or disable it.
  Anyone with the link can see reminders for active contacts other than yourself from 30 days ago through
  365 days ahead, including names, follow-up notes and, with a public URL configured, contact links.
- **Review.** A link to a question highlights it once it loads. If it is not shown yet, choose **Load more**.
  Filter by kind, including uncertain fields, duplicate people or roles, title history, face matches,
  AI tag suggestions and Google changes.
  Undo applies only to the merge you were shown, even if the same records are merged again.
  If the contact or choices change before your answer is saved, Review reloads the list and leaves the decision to you. Select any suggested tags again. Undo keeps questions you have already dismissed closed.
  If another window answers while you are correcting a field, Review keeps your text on screen so you can copy it and open the contact. It does not apply the correction automatically.
  If your answer fails after the question disappears, Review shows the contact name and reason until you dismiss the notice.
  In **Review**, choose **Scan all contacts for duplicates** or run `mynetwork scan-duplicates` to check active contacts in the background.
  The scan skips pairs you marked as different people. Undoing a merge can bring the question back.
  If you cancel the scan, questions it has already added stay in **Review**.
  The result shows when the scan finished.
  The server runs duplicate scans and face threshold measurements one at a time. It can still prepare new cards during either task.
  Pending questions follow the contact and role you keep. Undo independent contact merges in either order. When a duplicate question reopens, it follows each person through any remaining merges. Once you undo them all, the question returns to the original pair. Decisions to keep people or roles separate still stand.
  If detaching a card removes a contact, their duplicate questions disappear too. At startup, after a restore and when you reload Review, the app updates pairs to the contacts you kept and dismisses pairs with missing contacts.
  Merging contacts or undoing a merge refreshes open face questions using the faces currently confirmed for each contact. If no strong match remains, Review withdraws the question and asks again when a strong match returns. Undo returns unchanged card matches to the original contact and keeps newer matches and your answers.
  Review enables **Merge**, **Different people** and **Dismiss** only when both contacts match the question.
  If a merge or undo changes the pair you saw, Review leaves your answer unsaved and shows the current pair so you can decide again.
  The preview shows which roles will move or combine and counts cards on both contacts, including archived cards, that would list the holder as introducer. Merging clears those links. Undo restores them unless you have changed them since.
  Distinct extensions and address translations stay visible on the contact you keep.
  When roles at the same organization differ in department, dates or titles, both stay visible. In Review, preview a role merge or keep them separate.
  The preview counts separate roles and details with a new extension, label, translation or status. If the result exceeds an edit limit, the preview warns you and the merge stops without losing data.
  When you undo a contact merge, later titles, contact details and card links stay with the contact you kept. This includes translations and phone extensions added to existing entries. The other contact gets the original values back. Undo leaves changed or recreated card links and later card assignments in place and tells you what stayed. If a later role merge used any of these records, undo the indicated role merge first.
  If you move a work number to the kept contact’s personal details or another role they keep, the original number returns with its role. Only an edited copy stays where you moved it. If both roles go back, the number goes back under the role you chose. If you removed the original role, the number stays where you moved it.
  If undo would leave either contact over an editing limit, both stay merged and nothing changes. For example, a role can have up to 100 contact details and 50 titles. Edit the merged contact to make room for the returning entries, then try undo again.
  If you combine a tag the keeper already had with a tag copied during the merge, undo keeps the combined tag.
  If you combine tags copied by two contact merges, undoing the earlier merge removes the combined tag from the keeper.
  Undo keeps tags you added back, renewed face rejections and your newer choice of profile. It removes only the note added by that merge. If you edited the combined note, undo leaves it intact and asks you to check it.
  Only older merges without copy tracking can trigger an uncertain origin notice. Undo removes identifiable copies of tags and face rejections and lists the ones it cannot identify.
  Open title questions compare the printed card with the current role and show the latest card dates. Review labels titles that your answer leaves unchanged. If you unlink the card from the role, answering dismisses the question without editing the contact.
  After undo, questions about cards that stayed with the contact you kept stay with those cards.
  Permanent deletion removes the contact’s edit and merge entries. The change log records the deletion with
  the contact ID, the number of cards and whether you deleted those cards.
  Deletion also clears the contact’s private data from shared merge history and **Review**, including answered questions, even after undo. The other contact’s history no longer includes the deleted ID. Deletion removes that person from import suggestions and clears their ID from tag suggestions and background research jobs. The app discards late answers to those requests. It cannot recall data already sent to an AI provider. If the work details sent for tag suggestions change while you wait, the app discards those suggestions too. Import reports keep row numbers and counts and show “Deleted later” instead of a link. You cannot recover a deleted contact by undoing a merge.
  Permanent deletion also removes scores from that contact’s faces in answered questions and merge history, even if another name was shown. Review keeps the answer and its date. A remaining contact appears with their own recorded score or drops off the list if they had none.
  Cards, photos and faces you reassigned after undo keep their open and answered questions. The same applies to cards already in drafts. You can delete the contact’s cards and photos too. If you keep them, cards return to drafts without that contact’s questions and photos lose their contact link. Questions about unassigned faces stay. Outside Google sync, if a question about other people links to the deleted contact only through a merge, Review removes just that link. In the remaining title questions, Review keeps the printed details and your answers and removes the deleted contact’s stored details. This includes temporary department or title edits made while the role was merged, even if you detached the card.
  **Google Contacts is an exception.** Deletion removes entire Google questions that may contain the deleted person’s details, including past answers. It stops sending other contacts whose Google copies may contain those details. A notice shows how many and links to **Settings → Google Contacts**. The list and each contact’s page explain why. **Send again** creates a new contact on the next send. Delete the old copy yourself in Google Contacts if you no longer need it.
  If you undo a chain of merges and a role returns to its original contact, deleting an intermediate contact leaves the original department and titles in Review.
  You can still undo other merges. If deletion removed a field’s previous value, undo leaves that field unchanged and asks you to check it.
  On a contact’s page, merge two roles manually to combine titles, contact details and card links. Organizations stay separate.
  You can undo the merge while the merged role remains unchanged. Undo needs room for one more role. If the contact already has 100 roles, nothing changes.
  Check the other roles and make room without changing the merged role or its position. Save, then use your browser’s Back button to return to **Undo merge**.
  If you came here to undo a contact merge, finish undoing the role merge first. Then return to the other contact and try again.
  Undo chained organization merges in reverse order. Undo stops if a moved role was deleted or reassigned,
  even if it later returned to the same organization. It also stops if the organization you kept would
  have no name in either script, or if an older merge lacks the history needed to verify moved roles.
  Merging or undoing refreshes search for all members. Saved card drafts follow the chain to the active organization.
- **Contact search.** Search saved contacts and text from their linked, unarchived cards, including
  other printed text. Use **Cards** for standalone drafts. Keywords match both scripts, phones, e-mails and notes.
  Filter by tag, organization kind, dates, follow-up and face. You can ask AI to turn a question into
  those filters. You can also find someone by a photo of their face. Search and duplicate checks match Traditional and Simplified Chinese
  in either direction and preserve the original text. Search keys are rebuilt automatically after an
  upgrade that changes how they are generated and after every restore.
  On **Search**, this browser remembers up to eight distinct keyword searches and questions.
  Repeating one moves it to the top. Every space-separated word must match, including in filtered exports.
  Keywords allow about 200 characters and questions about 500. If AI identifies neither a search nor a useful filter,
  the app searches for every word in the question. With more than about 200 characters, it asks you to shorten the question.
  AI can return up to 8 keyword groups with up to 8 alternatives each, up to 50 tag filters, about 60 characters per keyword and about 300 for the summary.
  If any limit is exceeded, the app skips the search and keeps your question for editing.
- **Output.** Choose a template (classic, modern, minimal) and show the local script, Latin script or both.
  From a confirmed card, open its linked contact’s digital card and choose a role.
  The installed app exports each role’s digital card as SVG, PNG (300 or 600 dpi) or a print sheet with crop marks.
  You can copy the vCard, share it as a file where the browser supports sharing, or download the QR code alone
  as PNG or SVG. Each carries public fields only.
  If the vCard is too large for the QR code, it drops social accounts, “Other” entries and fax,
  then websites and addresses, then the department and
  the second script of the name, organization and titles. The smallest version keeps the name, organization
  if present, current titles, first phone or mobile number and first email address. It drops contact labels,
  name reading and former titles. If that still will not fit, the card omits the QR code. The print layout uses
  the full details but can truncate text or omit lines that do not fit. This also applies to your profile under My card.
  In the [Pages demo](https://ted-h-com.github.io/my-network/#designer), you can download SVG and a public vCard.
  The vCard matches the QR code, including any reductions, even when all the printed lines fit.
  If no code fits, you get the full public vCard. Install the app for PNG and print sheets.
  You can also print an A4 or Letter scan sheet at true size (90×54, 91×55, 88.9×50.8, 85×55 or 85.6×54 mm).
  It uses the cropped card photos, or the originals when there is no crop. Select 1–200 scans and 1–20 copies
  each. Print fronts alone, backs beside fronts or on both sides. A scan PDF holds up to 500 printed sides,
  counting copies and backs. For digital cards, choose an accent color, an optional photo and 1–100 copies. Both sheet types default to A4 with crop marks.
- **Scheduled backups.** In Settings → Storage, turn on monthly server backups, choose whether to include photos,
  back up now, download or delete a backup.
- **Exports and backup.** See [Exports](#exports-and-interoperability). Backups are ZIP files that restore into an
  empty installation on either backend.
- **API and MCP.** A REST API with read or write tokens, and an MCP server (HTTP and stdio) so AI assistants can
  share the same address book.
- **Version check.** **Settings → About** shows the server version. Choose **Check for a newer version**,
  run `mynetwork release-check` or call `POST /api/settings/release-check` as the owner to query GitHub.
  A newer release links to its notes. The app never checks for or installs updates automatically.
- **Private by default.** One owner, passphrase sign-in by default, no telemetry. Face matching runs locally.
  Docker includes the models. Other installations fetch missing or damaged models by default.
  Optional AI, Google authorization and sync, LINE and Supabase storage use the services you configure.

## Where your data lives

| Backend | Records | Pictures |
|---|---|---|
| `local` (default) | `<data>/my-network.db` (SQLite, WAL) | `<data>/blobs/` (files named by SHA-256) |
| `supabase` | Postgres schema `mynetwork` | Storage bucket `my-network` |

`<data>` is `~/my-network-data` with the installer, `/data` inside the container, `./data` otherwise. It also holds
`master.key` (encrypts stored AI keys, Google credentials and the LINE channel secret, so keep a separate copy) and, outside Docker, `models/` with the two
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
is still waiting, the server marks that step as failed. **Read again** requires a draft and an AI
provider. **Read waiting cards** only queues prepared drafts. If preparation failed, the reprocess API
can retry it. Without AI, you can change the picture or outline to start preparation again.
Card detail in the API returns the stored reading and draft source. The editor offers a reset
without a side-by-side comparison.

**Upload queue.** Select the unsent count to see each photo and its state. Each page shows up to 50 rows and thumbnails.
Captures appear in the order they entered the queue, oldest first, with the capture key breaking ties.
Photos in a batch keep their review order.
You can retry or discard a paused upload.
Uploads resume from any screen when you reconnect with the app open and signed in.
If saving on this device fails, **Retry** uses the original photos and your choice to include or skip meeting details.
If an upload finishes while you sign back in after a session expires, **Add card** shows the confirmation and
card link when you return. Reloading or signing out clears this confirmation.

Other ready cards get a turn before a failed upload retries. When the server specifies a delay, the queue
waits at least one second and honors longer delays even after a reload. Without a retry time, temporary failures
retry at increasing intervals. If the upload queue reports a quota error, choose **Retry** when quota returns.
AI reading happens after upload. If the AI quota runs out, the saved card stays in drafts.
If the server refuses a photo, replace it in the queue to retry with the other photos and meeting details intact.

If the server received a card but its reply was lost, retrying cannot recreate a card you deleted.
The queue removes that entry and tells you. The server and backups retain only the capture key and time
for this check.

See [photos sent through LINE](#optional-inputs-名片快手-backups-and-line) for what the receiver downloads and how it handles repeat deliveries.

**Capacity.** There is no built-in limit on the number of people or cards. One person holds up to 100 roles,
a role up to 50 titles and 500 cards. Each input image is limited to 80 million pixels. Ordinary uploads default to
25 MiB per request (`MYNETWORK_MAX_UPLOAD_MB`, 1–200). Web backup inspection and restore have a separate
upload limit (`MYNETWORK_MAX_RESTORE_MB`, default 4096 MiB). See [Performance](#performance) for
import timings and the [benchmark report](site/src/data/bench.json) for the full suite.

**Field limits.** When text exceeds a limit, the editor keeps it in full and shows the count under the field.
Contact, organization, card draft and tag fields, keyword searches and tag suggestion inputs count Unicode code points.
For example, `𠮷` counts once and a combining mark counts separately. AI questions, AI card readings and API token names
count UTF-16 code units, so `𠮷` counts twice. Spaces at either end of a keyword search or question do not count.
If a value or list exceeds its limit, the app skips the whole AI reading or just the affected QR code, shows the field and its limit, and lets you read again or type the details.

| Fields | Maximum, in order |
|---|---|
| Name, organization, department or title, per script | 500 |
| Reading or nickname / detail label / extension / tag name | 200 / 100 / 20 / 60 |
| Contact value / person note / role note / follow-up note | 2,000 / 20,000 / 4,000 / 2,000 |
| Meeting occasion / introducer text / card note | 500 / 200 / 4,000 |
| Card draft on creation, save or confirmation — other text items / length of each / uncertainties / path length / reason length / whole draft as compact UTF-8 JSON | 100 / 4,000 / 100 / 200 / 4,000 / 4 MiB |
| AI reading including QR additions — roles / titles per role / details per list / suggested tags | 20 / 20 / 50 / 8 |
| AI reading — other text items / length each / languages / uncertainties before and after checks / length of each AI reason before QR checks | 30 / 1,000 / 10 / 60 / 300 |
| Tag suggestion input — roles / titles per role / addresses / other text items / code points per script of each field or per other text item | 8 / 8 / 6 / 12 / 300 |
| Tag suggestions — source cards / tags per vocabulary / request timeout | 20 / 200 / 45 seconds |

**Settings → Storage** shows the backend, database and file locations, file count, space used, free space
when available and the current upload limit.

**Scheduled backups.** Off by default. The owner must accept the retention rule before enabling them.
Once per calendar month in the installation time zone, the server stores `my-network-YYYY-MM.zip` and its
whole-file checksum `my-network-YYYY-MM.zip.sha256` in `<data>/backups/scheduled/`. The server keeps the three
newest verified months and the latest complete backup with photos (up to four in all).
If requested photos were missing, the server shows how many and keeps that incomplete copy for the month
unless you replace it with **Back up now** after restoring the files.
A month the server was off for is skipped.
The server checks the ZIP against its checksum. It reports and keeps damaged files separately, and the next
scheduled run makes a fresh backup if this month’s copy is damaged. **Back up now** asks before replacing
this month’s verified backup and shows its month, size and whether it contains photos.
If an automatic backup fails for a reason other than server shutdown, the server waits 24 hours before
retrying, but you can use **Back up now** at any time.
Turning this off keeps existing backups. Manual downloads are unaffected. To restore, download a backup,
then use Restore under Export & backup.

**Backups.** Use Export & backup or `mynetwork backup [--no-photos]`. The ZIP includes contacts, cards,
settings and other records, with the pictures they reference unless you omit them. It excludes sessions,
sign-in secrets (including the passphrase hash), pending Google authorization and import previews, the job queue,
the private calendar link and the master key. It includes API token hashes. After restoring an older backup,
check Settings → API tokens and revoke any you no longer use.
Keep the ZIP private. The archive itself is unencrypted. The master key protects stored AI keys,
Google credentials and the LINE channel secret.

**Restore.** Use Export & backup or `mynetwork restore <file>` to move between SQLite and Supabase.
If background work is queued or running, wait for it to finish or cancel it where available before restoring.
After an interruption, restart the server to clear work it can verify has stopped. On Supabase, a crash
on another host or in a previous container can leave a reservation that blocks restore or startup.
Ask the database administrator to verify the work has stopped before clearing that reservation.
The target must have no people, organizations, cards, person photos or faces. For a SQLite CLI restore,
stop the server first. Both `serve` and `restore` need exclusive access to `mynetwork.lock`. Supabase skips this lock.
With Compose, put the archive in the project directory as `backup.zip` and run these commands there.
Use the same data path as the service.

```sh
docker compose stop my-network
docker compose run --rm -v "$PWD/backup.zip:/backup.zip:ro" my-network restore /backup.zip
docker compose start my-network
```

If a backup marks several contacts as your profile, restore keeps every contact, clears the conflicting marks and lists the names. Edit the right contact and select **My profile**.
If restoring an archived contact would create a second active profile, clear **My profile** on one contact first.
The web app inspects one upload at a time and keeps only the last successful inspection for up to 30 minutes.

If you deleted a card before its photos were prepared, restore it with the photos. The next background
check can queue the skipped preparation again. When recovering that work, the app checks the local job
history for the same card and photo revision. If a reading already ended, the app marks the pending
reading as failed so you can retry it manually. Finished jobs normally stay on this installation for
one week. Without that history, a pending reading can run again and incur another charge.

Restoring a card with imported fields gives no new permission to send it to AI. If you never requested
a reading or the provider or server URL has changed, confirm the destination before sending.

Restore keeps local API tokens and capture keys, preferring local rows when primary keys match.
If the restored AI key is unreadable, restore can reuse a working local key with its provider and URL.
Check the AI settings and whether Google or LINE needs to reconnect.

Before extracting any files, the web app and CLI check the combined size of all ZIP entries.
The uncompressed total must stay within both limits, four times the restore upload limit
(16 GiB by default) and 100 times the combined compressed size. A ZIP can have up to 2 million entries,
a 144 MiB manifest, 64 MiB per record line and 256 MiB per image.
The browser first calls `GET /api/backup/preflight`. A 204 means the checks passed at that moment.
The server does not reserve a snapshot. The download repeats the checks.
Before streaming a ZIP, the web app and CLI check size and entry limits using recorded picture
sizes and the largest possible manifest. Pictures stay uncompressed. Text is compressed only if
the running ratio stays at or below 99 to 1. The web upload limit still applies on restore.

The Export & backup screen and the CLI show the schema upgrade before you confirm. Restore applies the intervening migrations to a
temporary copy of an older backup’s records. If the backup is newer, update My Network first. Unknown schemas are refused.

Restoring `test/fixtures/backups/v0.1.0.zip` took **187 ms on SQLite** and **1041 ms on local Postgres**.
We measured revision `64137af` in the [benchmark environment](#performance). These are medians of three calls to
`restoreInstallationBackup` after one warm-up per database. Each used a fresh installation with local
image storage. Timing includes ZIP verification, migration, all 93 images and cleanup.

## Exports and interoperability

In **Export & backup**, filter active or archived contacts, pick a vCard version and choose whether to
include photos. For bulk vCards, the API also lets you choose the preferred script, audience,
one card per person or per role, and extension format.

| Format | What it carries | Meant for |
|---|---|---|
| vCard 3.0 | The name, organization and title fields show both scripts when available. The street field holds the full stored address. An owner card for a person summarizes additional roles in the note. | Phones and address books, including Google Contacts |
| vCard 4.0 | One owner card per person keeps role and contact detail history. Public cards omit personal contact details, notes, tags, retired contact details and record IDs. A public card for a person includes only current roles. If you select a former role, the card can show its organization and title and mark the role as past. | Software that reads vCard 4.0 |
| CSV | 35 columns covering people, role history, contact details, tag categories and follow-up | Spreadsheets; imports back into My Network |
| Google Contacts CSV | Google's own column headers; both scripts in name, organization and title; the address verbatim | Google Contacts import |
| JSON | Selected contact records, export time, format and version, and app version | Scripts and other tools |
| ICS feed | Follow-up dates | Phone and desktop calendars |
| ZIP backup | Records and optional pictures. See [backup exclusions](#where-your-data-lives). | Include pictures to move the installation. |

**What comes back when you import a file as new people**

- **vCard 4.0** (owner, one card per person) restores both scripts, reading, nickname, every role and ordered title, contact ownership and history, categorized tags, notes and follow-up. Keep the My Network properties intact. An embedded PHOTO becomes one normalized portrait.
- **My Network CSV** restores those same fields without photos. The header now ends in `title_order`, `contact_metadata` and `tag_categories`. Imports also accept the original 32-column files. Blank titles are ignored without changing which titles are current or past.
- **vCard 3.0** restores visible fields and recognizable role summaries. Accounts remain links or notes. Shared numbers, script boundaries, labels and role ownership can be ambiguous.
- **Google Contacts CSV** restores the main role, visible contact details and labels. Additional roles, accounts and follow-up remain in Notes. Address variants import separately.

vCard 3.0 and Google Contacts CSV omit retired details and numbers on former roles in a per-person export. They flatten tag categories and can normalize numbers. For record IDs, timestamps, source cards and the full photo collection, use a ZIP backup with pictures.
vCard 3.0 writes a tax ID into the note, where a phone’s address book shows it. When the exported vCard has one role and the number holds only digits, vCard 3.0 and 4.0 also write it as `X-TAX-ID`.

The export keeps each stored address together, including the Latin version when available. It does not
romanize the address or split it into city, region and postcode.

Import reads vCard (2.1, 3.0, 4.0) and CSV files from Google Contacts, Outlook and similar address books, in
UTF-8, UTF-16, Big5, GB18030, Shift_JIS or EUC-KR. Check the encoding, unmapped columns and possible duplicates
in the preview. Each match is skipped unless you choose otherwise. In CSV, vCard, Google and 名片快手 previews,
choose **Show only rows that need your decision**. Compare each numbered match’s organization,
title and reasons for matching before you choose a person.
In **Export & backup → Import contacts**,
you can add the match as a separate person or merge it into the existing contact. A merge adds new roles,
titles and contact details, fills empty fields and appends new note lines under a dated heading. Importing the same file again does not repeat note lines.
It never overwrites stored values. The command line skips matches or, with
`--duplicates new`, keeps them as separate people; it never merges.
When importing a vCard, My Network splits `…;ext=123` into the number and extension and uses `X-COMPANY-ENGLISH-NAME`, `X-DEPARTMENT-ENGLISH` and `X-TITLE-ENGLISH` to fill the English company, department and title fields when the role is clear and the values do not conflict.
When a vCard has exactly one role and its `X-TAX-ID` holds only digits, the number fills that role’s tax ID field; otherwise it stays in the note.
The import preview shows which organization each role will use, including matches through former names.
You can choose a different existing organization before importing. Unmatched names are marked for creation.
My Network files distinguish organizations by kind and spelling. If one script is missing, a former
name can still match when the supplied name and kind identify a single destination.
If a manually selected organization is deleted before import, only that contact fails.
Check the report even when the contact was saved. Its photo can fail separately.

See [importing a 名片快手 backup](#optional-inputs-名片快手-backups-and-line) for ZIP and JSON files.

Facts about phone import behavior that the exports rely on, with sources: Android's vCard parser
([AOSP `com.android.vcard`](https://android.googlesource.com/platform/frameworks/opt/vcard)) keeps only digits,
`*`, `#` and a leading `+` in phone numbers, and turns `p` into a pause and `w` into a wait; the Google CSV header
names follow [Google's template](https://support.google.com/contacts/answer/15147365). How iPhones treat a pause
inside a phone number was not verified, so the extension format is a setting described by what it writes.

You can also [open My Network from a personal LINE menu](#optional-inputs-名片快手-backups-and-line).

## Optional inputs: 名片快手 backups and LINE

Besides the camera and file uploads, you can optionally import a 名片快手 backup or send photos through LINE.
LINE is off by default and has been tested only with a local emulator. The backup importer has no switch and runs only when you supply a file.

**Importing a 名片快手 backup.** In **Export & backup → Import a 名片快手 backup**, preview a ZIP or JSON file and choose what to do with each record. The import makes no AI requests.
You can also [preview and import through the API](docs/api.md#名片快手-backup-preview) or run `mynetwork import-wallet backup.zip` to preview. Add `--apply` to follow the suggestions. The CLI queues picture preparation for the server using the same storage, even if it starts later.

- For a new record **with a picture**, the importer suggests creating a card and a contact if it finds a name, organization or contact detail and no possible match. Otherwise it suggests saving a draft in **Cards**. This screen cannot merge a record with a picture into an existing contact. The card note lists any family and given names recorded separately. When the importer creates a contact, it saves complete name pairs during confirmation.
- If you choose **Undo confirmation** and **Also remove details added by this card**, the card returns to drafts. An unchanged contact created solely from this card is removed. If you edited the contact after import, it stays.
- **Without a picture**, you import only a contact. If there is a possible match, nothing is saved until you choose to merge with a suggested contact or create a separate one. You can also skip the record. Records without pictures have no capture key. Later imports use ordinary contact matching by name, email or phone number.
- If an import fails partway through, successful records stay saved. The report pages through all failures, and the CLI lists each failed record number, reason and last completed step. If confirmation fails, open the saved draft to finish confirmation. Use the card note to fill in the family and given names manually.
- If the connection drops after you select **Start import**, the web app tries to check progress. If another tab already started an import from the same preview, the app will not repeat your old choices. Review the latest results before deciding whether to create another contact.
- To retry, review the unsaved records in the same preview. Choose an action for each record you want to retry, then select **Start import** and confirm. This skips all other records, including saved contacts without pictures. The next import replaces the report. Finishing the preview, replacing it, an hour of inactivity or a server restart clears it.
- The preview splits categories at `、`, trims each part, drops blanks and suggests each distinct name once as a custom tag. No tags are selected by default. The preview blocks a record with more than 200 selected tags or a tag longer than 60 UTF-16 code units. A matching tag keeps its existing category.
- For records with pictures, the preview shows **New**, **Already here** or **Permanently deleted**. The capture key is a SHA-256 digest of the source creation time paired with the SHA-256 of the front image bytes. The original takes precedence over the display image. Without a creation time, it uses a null time and the SHA-256 of the source fields in a fixed order instead.
- A separate SHA-256 digest covers those fields and the original and display image hashes, when present. The preview compares it with the digest saved when the card was created, if available. Import choices do not affect either digest. A repeat import skips a known key even if the content changed. After permanent deletion, the server and backups keep only the key and its creation time in `capture_key`, so importing the same file cannot bring the card back.

[名片快手 (Business Card Wallet)](https://github.com/mfhsieh/business-card-wallet) is an independent project by another author. My Network reads the backup files it exports and contains none of its code.

**Setting up LINE.** Set [`MYNETWORK_PUBLIC_URL`](#configuration) to a public HTTPS address without credentials, a query or a fragment. Both menu types need this address. For photos, LINE must be able to reach your webhook.

You can check both URLs before saving any LINE credentials. Keep any path prefix in `MYNETWORK_PUBLIC_URL`.

| LINE setting | URL |
|---|---|
| Messaging API → Webhook URL | `<MYNETWORK_PUBLIC_URL>/api/line/webhook` |
| LIFF → Endpoint URL | `<MYNETWORK_PUBLIC_URL>/line` |

To print both URLs, run `docker compose exec my-network mynetwork line status` with the container running.
For the [Node installation](#quickstart), use `node dist/cli/main.js line status --data-dir ~/my-network-data` with the same environment as the server.

<a name="line-proxy"></a>**Reverse proxy setup.** The simplest choice is an origin such as `https://cards.example.test`. Forward `/` and everything below it unchanged to My Network. If you change the address, update the URLs in LINE too.

- With a prefix such as `/app`, keep the app at the same origin’s root. A proxy that serves only `/app/` misses regular sign-in at `/login`, page redirects, assets and `/api/`.
- Forward `POST /app/api/line/webhook`, `GET /app/line`, its `/capture`, `/cards` and `/people` subpaths, and `POST /app/line/session`. You can pass these paths unchanged or strip `/app` from all of them before forwarding. Preserve the method, query and body. Use a prefix outside `/api`, which is reserved for the app. If your prefix starts with the `/api` segment, strip the prefix at the proxy.
- External-browser menu buttons also include the prefix. Redirect `/app/capture`, `/app/cards` and `/app/people` to their root paths in the browser, keeping `?openExternalBrowser=1`. If you use Google Contacts, forward `/app/api/google/callback` internally to `/api/google/callback` with the query intact.

**LINE channels**

- For photos and menus, create a LINE Official Account and enable its Messaging API. Use the resulting channel’s **Messaging API channel ID** and **Channel secret**. An administrator can find the secret under **Basic settings**. You may find the ID on that tab too (to confirm).
- On the channel’s **Messaging API** tab, enter the **Webhook URL** above and turn on **Use webhook**. LINE requires HTTPS with a certificate from a widely trusted authority. New accounts also send their own greetings and automatic replies by default.
- For sign-in, get the **LINE Login channel ID** from **Basic settings** on a LINE Login channel. Add a LIFF app to that channel using the **Endpoint URL** above and select `openid`. Copy the **LIFF ID**. A new channel starts in **Developing**, where LINE’s documentation allows only accounts with the Admin or Tester role. Whether that lets you sign in as the channel’s Admin without publishing the channel remains to be confirmed.

**Settings → LINE.** Save the settings for the features you want. The corresponding controls appear below the form.

1. Under **Channel settings**, turn on **Enable LINE**. Enter the messaging ID and secret for **Receive card photos**. Enter the Login and LIFF IDs for **Open from LINE and sign in with LINE**. You can enable both. Turning off the master switch pauses photo reception, menu operations and LINE sign-in while keeping the settings. Even with the switch off, **Test the connection** uses the saved messaging ID and secret to obtain a token from LINE and saves the Official Account profile.
   When you change messaging channels, the save question lists what will be cleared, including any secret you have not replaced, photo and sign-in links, profile and menu record. Changing only a Login or LIFF ID clears just the sign-in link.
2. **Receiving card photos** shows the **Webhook URL** and link status. With LINE and reception on, choose **Create a link code**. Send the eight characters from your own LINE account directly to the Official Account within ten minutes. The code appears once, only in this tab. Using or replacing it invalidates it, as do 20 distinct wrong messages. **Refresh** updates **Delivery status**, including when counting began, the last signed request, the last outcome and counts by outcome.
3. **Personal rich menu** lets you choose **External browser** or **Inside LINE (LIFF)**. Use **Create menu** or **Create again**, **Check with LINE** and **Remove menu**. A hint appears if the menu language differs from the installation language.
4. **LINE sign-in** shows the **LIFF endpoint URL** and **Address to open in LINE**. To link your account, open the second address in LINE while signed out of My Network. In the same browser, sign in with your passphrase or Supabase Auth, check the pending LINE account and confirm **Link this LINE account**.
5. **Disconnect LINE** lists the items to clear before you confirm.

Use `mynetwork line check` to test the saved channel, or see the API for [settings and CLI commands](docs/api.md#line-settings-and-cli), [photo delivery](docs/api.md#line-photo-delivery) and [menu operations](docs/api.md#owners-line-rich-menu).

**Photos sent to your account.** Only direct messages from the account linked for photos can create cards. Apart from link codes, My Network silently ignores other senders, groups, rooms and externally hosted images. Other message types from your linked account prompt you to send a photo.
The server downloads images and file attachments from LINE. It accepts JPEG, PNG and WebP up to `MYNETWORK_MAX_UPLOAD_MB` each (25 MiB by default) and 80 million pixels. The signed webhook request itself is limited to 128 KiB.
Each saved photo becomes a separate draft for AI reading under your usual settings and budget. The receiver replies with fixed text. For a set, only the last numbered photo can trigger a receipt. A partial receipt gives the number saved out of the total. No receipt goes out if none were saved.
Switching off reception, changing channels or unlinking prevents downloads in progress from adding cards under the changed settings. After a restore, relink the same channel if needed. Even with a new master key, redelivery skips saved and permanently deleted cards.

<a name="line-entry"></a>**Opening from LINE and signing in.** Open `https://liff.line.me/{LIFF ID}` in LINE. On your first signed-out visit, follow the linking steps above within ten minutes. Starting the link again with the same LINE account, login channel and LIFF app replaces the pending request and restarts the ten minutes. On later visits through LIFF, My Network signs you in automatically only if your LINE account matches the one you linked for sign-in. Link your account separately for photos and for sign-in.
The main site still uses your passphrase or Supabase Auth.
Only this entry page loads LINE’s script from LINE’s servers at run time, and only when LINE sign-in is enabled and you are signed out. Neither this repository nor the built image includes the script. See [LINE sign-in under Security](#line-security).

**Personal rich menu.** With LINE on and your account linked for photos, **Create menu** sends LINE an image, labels and links to **Add a card**, **Cards** and **Contacts**. It uses your LINE user ID to link the menu only to you. My Network never sets this menu as the Official Account default or sends cards or contacts to LINE.
Run `mynetwork line rich-menu create` for the phone browser or add `--target liff` to open inside LINE with LINE sign-in enabled. Menu text uses the installation language at creation. Create the menu again to change it.
The screen, CLI and HTTP API share one menu operation at a time. An interrupted command can leave the menu busy for up to ten minutes. Use **Check with LINE** or `mynetwork line rich-menu status` to check the link and see any unfinished menu ID.
If creation fails partway through, you may have no linked menu. **Create again** or another `create` command cleans up a recorded unfinished menu first. If LINE returned no ID, check the name and time in the LINE console before retrying to avoid a duplicate.
Before unlinking the photo account, changing channels or disconnecting, use **Remove menu** or `mynetwork line rich-menu remove` to delete both the saved and unfinished menus. Otherwise they stay at LINE.

**Disconnecting, and restoring a backup.** Disconnect is available while LINE or LINE sign-in is on or there is something to clear. It turns off all switches and clears the secret, both account links, the saved Official Account profile and the menu record. Both channel IDs and the LIFF ID stay saved.
A restore keeps the connection only on the installation that saved the LINE settings and only if its master key can read any stored secret. A sign-in-only setup needs no secret. Otherwise the same local disconnect applies and you need to reconnect.

<a name="input-limits"></a>**Limits and what is not confirmed.**

- LINE was built and tested only with a local emulator. Neither the real service nor a real LINE client was used. Redirects and sign-in inside LINE, empty success replies and the current console screens remain to be confirmed.
- The server keeps link codes, delivery counters, pending sign-in identities and sign-in failure counts in memory. A restart clears them, together with the records used to ignore repeated messages (link attempts and the last successful link event). If linking was in progress, create a new code for photos or reopen the LIFF address for sign-in.
- The importer accepts up to 5,000 records and 64 MiB of JSON per 名片快手 file. Web uploads must fit both 700 MiB and `MYNETWORK_MAX_RESTORE_MB`. Records without a picture need a name, organization or contact detail.
- Text limits count UTF-16 code units. Names, organizations, departments and titles allow 500 each per language. A person and a role can each have 100 contact details, with 2,000 per value in each language, 100 per label and 20 per extension. Notes allow 4,000 with a picture or 20,000 without one. For long notes, choose to omit background material or skip the record. The preview blocks records still over a limit.
- If the encoded preview options exceed 4,096 bytes, the screen asks you to select fewer categories or all of them. Selecting all sends a single flag in place of the list of names.
- If you select a category made up only of punctuation or symbols such as `---`, the preview names it and blocks the record until you deselect that category and preview again.
- [Shoot several cards under Features](#features) requires HTTPS or localhost and has been tested only with a synthetic camera.

## Sync with Google Contacts

This optional sync was built and tested against the local emulator only. It still needs confirmation with a real Google account.

1. Set [`MYNETWORK_PUBLIC_URL`](#configuration) to your site’s HTTPS address. If it includes a path prefix, configure the [reverse proxy](#line-proxy). Apply the changes and sign in at the root of the same site.
   In **Settings → Google Contacts**, copy the redirect URI `<MYNETWORK_PUBLIC_URL>/api/google/callback`.
2. In your [Google Cloud project](https://console.cloud.google.com/), enable the People API. Set up the
   [Google Auth Platform consent screen](https://developers.google.com/workspace/guides/configure-oauth-consent).
   For an external app in Testing, add your Google account under Audience → Test users. Under Data Access,
   add `openid`, `email` and `https://www.googleapis.com/auth/contacts`. The first two identify the
   [connected account](https://developers.google.com/identity/openid-connect/openid-connect).
3. Under Clients, [create an OAuth client](https://developers.google.com/workspace/guides/create-credentials)
   of type Web application. Add the exact URI under Authorized redirect URIs. Enter the client ID and secret
   in Settings, select **Connect Google** and approve access within 10 minutes. Reconnect with the same account if prompted.
4. Choose everyone active or people with any of up to 500 selected tags. Save changes and choose **Send now**. Daily sync is
   off by default. When enabled, it schedules at most one run per local day and receives before sending.
   The same run can retry a temporary receive failure. If receiving ultimately fails or you cancel it,
   the run skips sending. During a send, cancellation
   takes effect after the current batch.
   If a send cannot confirm its hold on Google for 30 seconds, for example because the database stops
   answering, it stops before the next change and retries automatically.

For an external app in **Testing** with Contacts access, the refresh token
[expires after 7 days](https://developers.google.com/identity/protocols/oauth2). Daily sync stops and Settings
asks you to reconnect. Publishing the app (**In production**) avoids that limit. An
[unverified app](https://support.google.com/cloud/answer/7454865) can have up to 100 new users and may show
a warning you can accept for your own app. For your account alone,
[Personal mode](https://console.cloud.google.com/auth/overview/personal) skips verification and the warning.

Choose **Receive now** or run `mynetwork google receive [--json]`. For active linked contacts still syncing, **Review** shows changes to synced Google fields that still differ from local values.
Matching edits need no decision.
Sending preserves independent Google edits and asks before overwriting conflicting changes.
On receipt, Review shows previous values alongside changes or removals. Sending can stop automatically after a permanent deletion.
The unlinked count and date come from the last successful full read. After you switch accounts, **Last receive** hides the previous account’s preview count and date.
Importing contacts reduces that count by the number of new links.
Google may take several minutes to show recent changes. A full read requests the account’s Google contacts,
including unlinked ones. Tag selection limits sends only. My Network normally requests changes after the
first full read. If the sync token expires or the requested fields change, it reads all contacts again
and reuses open questions.

To bring in existing Google contacts, choose **Preview import** in **Settings → Google Contacts**.
Settings shows the check time when there is nothing to import and tells you when a preview stopped.
A stopped import shows how many contacts were created or merged. If you cancel while the import is
waiting to retry, My Network makes no further Google requests for that import.
If some contacts were saved, the report lists the rest as skipped.
If you cancel while the import is queued and nothing has been saved yet, you can still use the preview.
Check the connected account, then open the preview and check the organization and action for each contact. Possible matches
and duplicates start as **Skip**. Confirm the import to create people or merge into selected matches.
Each saved person links to the original Google contact so later sends update it. A merge into someone
already linked keeps their existing link. If sending has stopped for that contact, the merge keeps it stopped. The report flags these merges and skips contacts linked or
changed in Google since the preview. Preview again to see the latest values. Only labels managed by
My Network become tags. Birthdays go into notes.
If Google lists several organizations, work details keep their labels and go into the contact’s personal details because Google does not say which organization they belong to.
If you accept a change to another detail in Review and then move a work email to a role, the next send updates that email’s label in Google. Emails you agreed to remove stay deleted.
The first manual or daily send leaves imported values unchanged in Google, even when names, phone
numbers or notes look different here. It sends local differences such as a number kept in a merge.
If you accept a Google deletion in Review before the first send, other email addresses, phone numbers
and websites you kept in the merge still go to Google. Even if a personal and a work URL differ only
after `#`, accepting Google’s removal of either URL keeps the other one here.
Removing the work URL here and sending leaves the personal URL and its Google label intact.
If an older sync record cannot tell which detail to remove, check the proposed removal in **Review**.
If Google changed only an email’s label, accepting the label preserves the capitalization you kept here.
You can edit or remove these details before sending.

Only the owner can preview and apply in the web app. Google status in the CLI and MCP shows the pending
count and preview time for the connected account. Applying, replacing the preview, losing access,
switching accounts, disconnecting, starting over or restoring a backup clears it. The preview looks
up active matches when opened. Permanently deleted people disappear from the choices, and the
preview stores no copy of their local names or job details. The incoming Google contact can still contain those details.
A Google CSV import does not establish links.

**Take Google’s changes** applies unambiguous phone, email, website, nickname, reading and managed label
changes in one logged edit. Standard Google labels use the export language. Custom labels keep their
original wording. Review shows where new details will go. Work labels use the current primary
role when available. Other additions go to personal details. Edit names, organizations, titles, departments,
addresses, notes and ambiguous entries by hand. The next send replaces the parts My Network manages
unless you edit them first. **Keep mine** sends the affected fields back immediately. **Decide later** keeps
the person out of sends. Deleting a Google contact always leaves the person here.

Settings, `google status` and `get_google_sync_status` show the account and last send and receive. If the links belong to a
different account, you will see both addresses. Sync pauses until you reconnect the original account or confirm
**Start over with this account** in Settings. Starting over forgets local links, closes open Google questions
and clears pending creates and the sync token. Undoing a merge cannot bring back forgotten links, even if you
reconnect the original account. The original Google contacts stay in place. The next send creates all selected
contacts in the new account.

For selected contacts, My Network sends Google the same data as in Google CSV except `File As`.
This includes bilingual names, readings, nicknames, organization, department, titles,
current numbers with extensions, emails, verbatim addresses, websites, all
labels and notes (including other roles, accounts and follow-ups). No other records, photos, scans or private
vCard metadata are sent. The first send creates contacts for selected people without links, including CSV imports.
Before creating each batch, My Network skips anyone who changed, gained a link or is no longer active or selected.
The next send checks the current selection again. Later sends update only entries edited here and keep entries added in Google. If Google has changes you have not
reviewed, sending pauses for that person and asks you to review the changes.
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
If Google accepts an update after the sync lock expires, Review will not ask about labels added by that
update or ask again about a job change you already declined.

If Google rejects an entire update batch because a contact changed, My Network reads the contacts again,
compares the changes and retries any remaining updates once.

When edits conflict, Review shows what **Send mine** would change. If the contact, link or question changes
while My Network checks labels, it stops the update. Reload Review and check any remaining question.
**Keep Google’s** remembers your choice
until you edit that entry here again. **Decide later** keeps
the question open and skips the person on subsequent sends. Matching edits need no decision.
If you edit an entry by hand to match Google, the next read of that contact closes the question
when no differences remain. After sending, even a full read skips the matching edit.
If you and Google each remove one of two identical numbers, whichever copy you keep, numbers you added here
are sent without a question about the removal.

After you merge two people linked to different Google contacts, the next send normally asks in Review whether to delete
the extra contact in Google or keep it. Nothing is deleted unless you confirm deletion. Wait for Google to
finish before answering again, undoing the merge or permanently deleting the people involved. If the result
is uncertain, send again or answer the question in Review to check whether the contact is gone.
Manual and automatic stops survive a merge and undo. A stopped extra contact raises no deletion
question. If sending stopped for the person you kept, the send skips that person.

While Google Contacts sync is running, you cannot undo a contact or role merge or permanently delete a contact. Try again when sync finishes.

Undo restores unanswered Google questions that still apply, including **Decide later**. It closes all
previews of changes and conflicts opened for the person you kept since the merge, even for unrelated
edits. The next send or receive can ask again if the link is still syncing.

**Undo while both contacts still exist and sending continues.**
Taking a change to one number after undo leaves the other contact’s number pending removal from
the keeper’s Google contact. If Google relabels that number, **Keep mine** removes it immediately.
If you merge the contacts again or add the number back by hand, it belongs to the keeper again.
**Take Google’s changes** then applies a new label to that number.

If you recreated an inherited Google contact, the new contact stays with the person you kept. The next send asks what to
do about the restored person’s missing contact before creating anything for them. A restored link that is stopped skips this question.

An active link can follow a changed Google resource name. A stopped link keeps its old name and may
lose the new one. The renamed contact can then appear as unlinked or be offered for import. If several people share one Google contact,
Review asks whether to stop sending or create a separate contact. When ownership is unclear, My Network
pauses sends for everyone involved. Answer for each person who should give up the shared contact.
The next send keeps the remaining person linked. Review will not offer to delete a contact used by an active person.
Deleting the owner of a shared link normally leaves the other person’s open question or previous
Stop answer in place without the deleted owner’s details. The clearing rules below apply if the
question or link could contain details from a merge.
Sending stays paused on an open question until you choose to stop or create a separate contact.
While you decide and after you stop sending, an existing reservation for a shared contact keeps it out of imports and the unlinked count
as long as Google can find it by either old resource name. If neither name leads to it, the renamed contact
may appear as unlinked. If Google restores the other contact under its original name, it counts as unlinked
and you can import it separately.
Choosing **Create again at the next send** or using **Send again** after stopping releases the shared contact
for import. The next send creates a separate contact.

If a linked contact disappears from Google, choose **Keep here and stop sending** or **Create again at the
next send**. Both keep the person here. Archiving, deleting or deselecting a person here stops sends and
leaves the Google contact in place.

Choose **Send again** in **Settings → Google Contacts** or on the person’s page to resume sending.
For an ordinary stop, the next send compares both sides if the Google contact still exists and creates
a new one if it is missing. If the sync record was cleared, **Send again** skips the lookup and
the next send creates a new contact even if the old one still exists.

Disconnect removes the local refresh token even if Google cannot revoke access. In that case remove access
in your Google Account. Backups include links and encrypted credentials. Restore clears unusable credentials
and asks you to reconnect if the master key differs.
Restoring an older backup loses links made since that backup.
The next send creates those selected contacts again. After an interrupted create, check Google for duplicates
before confirming a retry in **Settings → Google Contacts**. The CLI cannot confirm this retry.

**Permanent deletion and Google Contacts**

Suppose you merge two people, send their combined details to Google, undo the merge and permanently
delete one person. My Network clears the local sync record for every surviving contact whose Google
copy may hold that person’s details and stops sending and comparing it. This also applies when undo
returned a link to its original owner. Deletion removes entire Google questions that may hold those
details, including answered or dismissed questions. It closes other open questions about changes,
conflicts or a missing Google contact for each affected person.

If sending stops, the deletion notice gives the count and links to **Settings → Google Contacts**.
Check the stopped list or the person’s page for the reason. Copies of links saved for undo are also
cleared but do not add to the count. If undo restores one, it is stopped and shows the same reason.

**Limits to keep in mind**

- After **Send again**, the next send makes a new Google contact. My Network leaves the old one untouched, including any details of the deleted person. They stay there until you delete the old contact in Google Contacts.
- Deletion still stops a contact that was merged, synced and separated even if a later send already corrected the Google copy.
- **Start over with this account** forgets all links. Recreating a contact forgets its old link. This loses the history of whose details may have been sent. A later import or new link treats the old copy as Google data.
- If Google creates a contact and the reply never arrives, My Network cannot tell that it exists. Check Google before retrying.
- A backup records only what was sent up to that point. After a restore, any details sent later can come back as Google data.
- If the reply arrives after the person who would receive the link was permanently deleted, the new contact stays unlinked in Google. This applies whether other people whose details were sent survived or were all deleted. The same happens if that person took over a different link before the reply arrived. A later import can offer the contact. Delete it in Google Contacts if you do not need it.
- Details you accept with **Take Google’s changes** or **Keep Google’s** belong to that contact, even if they came from someone else. Permanently deleting that other person does not remove them.
- Google may combine contacts, restore an older version or receive the same details again by hand. My Network treats those details as Google data, even if they belonged to a deleted person. The next receive or import can ask about them without identifying that person. Nothing is accepted without your answer. A question already open about such Google data stays open unless it falls under the clearing rules above.
- Some builds before the first release with Google sync kept no list of whose details could be in a link. If the history is still missing or marked incomplete, permanently deleting any contact stops the link and removes its Review previews, even after a later send, a refused update or an accepted Google change. The app cannot detect a gap if an older build saved a partial list as complete.
- Development builds that hid a deleted person’s details inside Google sync records and questions are upgraded the same way: each link holding such hidden details is cleared and stopped, and the affected people’s open Google questions close. An open question about another contact that shows hidden details, or details removed since, also closes. If the difference is still there, the next receive or send asks again.

## AI card reading

| | |
|---|---|
| Providers | Google Gemini, Anthropic Claude, OpenAI, any OpenAI-compatible server (for example a local model server) |
| Defaults | `gemini-helium`, `claude-opus-5-5`, `gpt-6.2-sol`; Settings suggests others and can list the models your key can use |
| Sent per reading attempt | One request includes the front and any back image (JPEG, longest edge up to 2048 px), decoded QR information and reading instructions. Images use the crop when available or the whole photo otherwise. Printed faces and visible background can be included. |
| Excluded from that request | Separate portraits, face records, other contact records and the notes field |
| Cost | Skipped readings make no provider request. Without a provider, the server can still fill drafts from QR codes. Setting up a provider does not automatically send waiting cards. Choose **Read waiting cards** to send them. Outages and rate limits can trigger automatic retries. Retries, rereads and evaluation may incur additional charges. The provider determines your bill. |

A card created with fields shows **Fields supplied on import** and **Not read by AI**.
**Read with AI** shows the provider and any custom URL before you confirm sending the card.
The first reading leaves your draft unchanged. **Use the AI reading** switches to the stored result
without another request. **Reset to imported fields** brings the supplied fields back.

In **Settings → AI card reading**, enter a model ID (up to 200 characters) or choose **List available models**.
You can also select **Test connection** or **Remove saved key**.
Use the provider’s final API URL. AI requests reject redirects, including redirects on the same server.

Plain-language search and tag suggestions for saved contacts call AI only when you request them.
Search sends your question, up to 200 tag names, the reply language, today's date and date ranges for the current
and previous week, month and year. It does not attach contact records.
Tag suggestions send one person’s organizations, departments, titles, addresses and
other printed card text. They omit other printed text from cards marked **Not read by AI**.
AI suggests only industry, function, region and expertise tags. It also receives
tags in those categories from your collection and the person’s record.
Tag suggestions omit the name, phone, email and notes fields. Questions, tags and other text can still contain personal information.
**Suggest follow-up wording with AI** is off by default. When you confirm, the configured provider receives only the current subject, message and letter language. Each suggestion counts as one AI call toward your monthly limits.
The signature stays local to the letter editor during this request. Check the preview for personal information already in the text, such as the recipient’s name.

**Public background research** is off by default and needs separate permission. Turn it on under
**Settings → AI card reading**, then open **Public background** on a confirmed card linked to a contact.
When you request a search, Claude or OpenAI receives only the contact’s name and the organization and
current titles from the card’s first role.
This version does not offer research for Gemini or OpenAI-compatible servers. Each finding must have a source.
Only findings you accept go into the contact’s note, with their links. Claude and OpenAI can charge for each
web search on top of tokens; the app’s monthly limits count calls and tokens, not searches. Built against a
local emulator and not exercised against the real services.

Each source must match an HTTPS link from a completed search in the same response. The app accepts
up to 12 findings with 1–5 distinct sources each. The limits are 1,000 UTF-16 units per finding,
2,048 per URL or title and 65,536 across the answer, with at most 512 list entries.
Exceeding a limit rejects the entire answer. Removing a finding from your note leaves it marked as
previously added. You can copy it with its links. The app will not put it back automatically.

**Usage and limits.** Under Settings → AI card reading, the owner can view 12 months of usage and limit monthly
calls and total input plus output tokens. Both limits start unlimited. Leave a field blank to clear it or set it to zero
to block new calls that count toward quota. The warning on **Overview** defaults to 80% (range 1–100%).
Months follow `MYNETWORK_TIME_ZONE`.
Changes from another device update untouched fields. If **Apply limits** finds a change you have not
seen, nothing is saved. The form keeps your edits and shows the saved values beside the affected
fields. Choose **Apply mine over these** to save your edits or **Use the saved values** to discard them.

The app counts calls for card readings, AI searches, background research, tag suggestions, follow-up wording, key
checks and evaluation cases, including pending and failed calls. The app may retry a request several times and
still count it as one call.
Model listings are recorded separately and use no quota. At either limit, the app blocks new calls that
count toward quota. A direct request such as a key check returns HTTP 429 (`quota_exceeded`).
If a background reading hits the limit, the upload has already succeeded and you can still edit the draft.
After raising the limit or waiting for the monthly reset, choose **Read again** or use **Read waiting cards**
on the Cards screen. To retry failed readings too, check **Include previous failures** before you start.
When you read waiting cards or compare readings, the app checks for one call and at least one token per card.
If the remaining monthly allowance falls short, it queues none of the cards. Read individual drafts,
select fewer cards to compare or raise the limit. Actual token use can be higher.
Tokens are counted when the provider reports them, so calls in progress can take you over the token limit.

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
`base`. Copy the three values from the usage response’s top-level `limits` into `base`. A stale base returns 409. Scripts can explicitly
send `base: null` to skip the check.

For some Claude models, the adapter requests Anthropic’s server-side refusal fallback
(beta `server-side-fallback-2026-07-01`). If the beta request returns HTTP 400, the adapter retries
without the beta. If a fallback model answers, check Anthropic’s rates for that model.

**What was and was not tested.** Every adapter was built from the providers' documentation and is tested end to
end against a local mock server (`tools/mock-upstream`) that speaks each provider's wire format, including errors,
rate limits and malformed answers. These tests do not measure reading accuracy on real cards.
To measure it, run `mynetwork eval <folder>` with photos and matching `.expected.json` files.
Each case can incur provider charges.

## Faces

Face detection and recognition run on your server with two models from
[OpenCV Zoo](https://github.com/opencv/opencv_zoo), YuNet (MIT) and SFace (Apache-2.0). The Docker image includes
both files (38.9 MB). Outside Docker, `MYNETWORK_FACE_MODELS=auto` checks SHA-256 by default, downloads missing
or damaged files from a pinned GitHub commit and retries failed downloads. With `manual`, supply the files or run
`mynetwork models fetch`. Check them with `mynetwork models status`. Use `off` to disable faces.
The release check contacts `api.github.com` only on request through About, the command line or the owner-only API endpoint.
GitHub sees the server’s IP address. The request includes no contacts, settings or installed version.

On a contact’s page, add or remove portraits, assign or reject face matches and set or clear an avatar.
Choose **Not {name}** to undo a face confirmation and stop suggesting that person for that face.
In **Settings → Face recognition**, check model status and install missing models when enabled.

When models change, the server rescans photos and printed portraits. Where face boxes overlap
closely, it updates faces in place and keeps your assignments and rejections, including rejections
for unassigned faces. Settings → Face recognition and `mynetwork models status` show how many
confirmed faces are current, pending or unmatched. Previously confirmed faces that the new model cannot
locate stay linked but are excluded from matching. In Settings you can review their old crops and keep or remove each face without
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
“same person?” question. By default, the detector returns up to 20 faces per image, each at least
40 px wide and high with confidence of at least 0.8. For faces printed on cards, the app keeps only
those scoring at least 0.9.

A second set has 46 colour public-domain photos of 19 people from US federal sources (official portraits and
event photos, dated 1971 to 2021 where known; all 1,035 pairs). At 0.363 no same-person pair was missed (0 of 39)
and 1 of 996 different-person pairs matched. At 0.5, 7 of the 39 same-person pairs fell short and no
different-person pair matched. [`tools/face-eval/modern.json`](tools/face-eval/modern.json) pins each photo by
URL and SHA-256. The repository does not include the photos. These results apply only to the labelled
photos. Casual phone snapshots have not been measured.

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
stored hashed. Copy each new token immediately. Revoke it before removing its entry.
With a read token, you see corrected pairs and counts in Review, and only the token’s last-used time can change. Write tokens can request another card reading.
Only the owner’s session can discard draft edits or view and answer Google review questions.
Review counts still include Google questions for both token scopes.

The [HTTP API reference](docs/api.md) lists every route and who can call it.
For `PUT /api/people/:id`, omit `familyName` or `givenName` to keep that part in both scripts.
Send `{"local":"","latin":""}` for the part you want to clear.

If you already have the fields, `POST /api/cards` also accepts a complete `draft` with the pictures.
The app prepares the pictures locally and keeps the fields. Only the signed-in owner can request the first AI reading.
After that, changing the pictures can trigger another reading. Once you confirm the card, the owner
can request public research or tag suggestions that use saved contact and role details even if AI has
never read the card.
The reference covers the parts, limits and conflict responses.

```sh
curl -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:8787/api/people?q=王"
```

This local MCP example uses the Settings label `my-network`. Settings uses the browser’s origin.
`token create` prints `mynetwork` and uses `MYNETWORK_PUBLIC_URL` or the configured server port on loopback.
Use the `/api/mcp` URL your client can reach.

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

Both scopes list every MCP tool. A read token calling a write tool gets a tool error.
Check `isError` first. On success, parse `content[0].text` as JSON. On error, it can contain JSON or plain text.
Paged tools take `limit` (default 20, range 1–50)
and `cursor`. Pass `nextCursor` back as `cursor` until it is `null`. Use UUIDv7 IDs and `YYYY-MM-DD` dates.

| Tool | Scope | Inputs | What it does |
|---|---|---|---|
| `search_contacts` | read | `query`, `filters`, `tags`, `organization`, `followup`, `sort`, paging | Search either script. Every word must match (about 200 characters total). All supplied tag IDs must match (up to 50). Use an ID for `organization` and `due` or `scheduled` for `followup`. Direct fields override `filters`. |
| `search_cards` | read | Optional `query`, `status`, `contact`, paging | Find cards, including unlinked drafts, without image bytes. The query allows 200 characters after trimming. Choose `active` (default, excludes archived cards), `draft`, `confirmed` or `archived`. Use a contact ID for `contact`. |
| `get_contact` | read | `id`, optional `roleId`, paging | Get current and past roles, details, tags, notes, follow-up and card introductions. To continue a role’s titles and details, send its `roleId` and its own `nextCursor` as `cursor`. |
| `list_organizations` | read | `query`, `kind`, `sort`, paging | Search by keyword (up to 200 characters) or kind and see member counts. |
| `get_organization` | read | `id`, paging | List members with current and past roles. |
| `list_tags` | read | Paging | Get tag IDs, categories and contact counts. |
| `get_dashboard` | read | `{}` | Get totals, due and upcoming reminders, recent contacts and open question counts by kind. |
| `get_google_sync_status` | read | `{}` | Check connection, selection, last send and receive, pending import count and preview time, open Google question count and number of stopped contacts. |
| `get_ai_usage` | read | Optional `month` (`YYYY-MM`, default current) | Get usage by purpose and model, limits and 12 months of totals ending in that month. |
| `ask_contacts` | write | `question` (1–500 characters), `limit` | An AI search that counts toward quota and may incur charges. If AI finds no search intent or filters, keyword search uses the whole question. Over about 200 characters, shorten it and ask again. Oversized interpretations are refused in full. To page locally without another AI call, use `search_contacts` with the returned `query` as `filters` and `people.nextCursor` as `cursor`. |
| `log_contact` | write | `personId`, optional `date` | Log contact, defaulting to today in the installation’s time zone. |
| `set_followup` | write | `personId`, `date`, optional `note` | Set the date or clear it with `"date": null`. Omit `note` to keep it, send `""` to clear it or supply new text. |
| `append_note` | write | `personId`, nonblank `text` | Append a dated paragraph. The combined note must fit the 20,000-character limit. |
| `add_tags`, `remove_tags` | write | `personIds`, `tags` | Supply 1–50 people and 1–50 `{name, category}` pairs. Adding creates missing tags. |
| `merge_roles` | write | `personId`, `keptId`, `mergedId`, `baseUpdatedAt` | Merge roles of one contact. Pass `updatedAt` from `get_contact` as `baseUpdatedAt`. Organization merges are separate. |
| `undo_merge_roles` | write | `personId`, `mergedId`, `mergeId`, `baseUpdatedAt` | Use the original `mergeId` and the contact’s current `updatedAt` as `baseUpdatedAt`. Undo needs room for one more role and stops if the merged role changed. |
| `create_contact` | write | `name`, `familyName`, `givenName`, `roles`, `contacts`, `note`, `tags` | Supply `name.local` or `name.latin`. Other inputs are optional. Each name part accepts `local` and `latin` (up to 500 characters each). Exports use the parts for a single script only when both are present and match the full name. Up to 50 current roles, 50 titles per role, 50 personal details and 50 tags. No role contacts or extension field. |

`create_contact` saves a separate contact and returns up to 20 matches in `possibleDuplicates` with IDs, names and reasons.
If the new contact was deleted or merged before the tool could read it back, the result includes `created: true`,
`present: false` and an empty `possibleDuplicates` list. Do not repeat the creation.
The tool opens no Review question. In **Review**, choose **Scan all contacts for duplicates** to find new pairs.

## Command line

Run `mynetwork -v` or `mynetwork --version` for the version. Use `-h` or `--help` on any command.
For the [Node example](#quickstart), use `node dist/cli/main.js` and put `-d <dir>` or `--data-dir <dir>` on the final
subcommand, including `doctor`, unless you exported `MYNETWORK_DATA_DIR`. The `setup-link` command
does not accept a data directory. For diagnostics in a running
container, use `docker compose exec my-network mynetwork doctor`. For SQLite restore, follow the
[stop and restart steps](#where-your-data-lives).

| After `mynetwork` | Options and behavior |
|---|---|
| `serve` | `-H` / `--host <host>`, `-p` / `--port <port>` (0–65535). Outside Docker, 0 selects a free port. |
| `setup-link <origin>` | Read the current code from standard input and generate a private link locally. Non-loopback origins also get a setup QR code. The command does not issue or verify codes. |
| `setup [--passphrase-stdin]` | Set the first local passphrase on the host. The flag reads one line from standard input. |
| `passphrase reset [--yes]` | Remove the passphrase, sign out all devices and print a fresh setup code. Revoke API tokens separately. |
| `token create <name>`, `mcp` | Token creation and local stdio both accept `--scope read` (default) or `--scope write`. |
| `token list`, `token revoke <id-or-name>` | List includes revoked tokens. Revoke by ID or unique name. |
| `google status`, `google receive`, `google send-again <person-id>` | Each accepts `--json`. Use the contact ID to resume sending. |
| `google send` | Prints JSON directly. |
| `cards` | List local cards, including unlinked drafts. Use `--query <text>` (up to 200 characters after trimming), `--status <status>` (`active` by default, `draft`, `confirmed` or `archived`), `--contact <id>`, `--limit <n>` (1–200, default 50) and `--cursor <cursor>`. Prints one line per card and the next cursor if available. Use `--json` for the same page as `GET /api/cards`. |
| `export <format>`, `backup [--no-photos]` | Export as `vcf`, `csv`, `google-csv` or `json`. Default files are `contacts.<extension>` and `my-network-backup.zip` (mode 0600). Both accept `--out <file>`, `--out -` for stdout and `--force` to replace a file. |
| `restore <file> [--yes]` | Inspect a ZIP and restore into an empty installation. `--yes` skips confirmation. |
| `import <file>` | Preview by default. Use `--encoding <label>` (e.g. `big5`) to override detection and `--apply` to save. `--duplicates skip` (default) skips address book matches and every row in each group of duplicates within the file. `--duplicates new` saves each as a separate contact. A photo can fail after the contact is saved. |
| `import-wallet <file>` | [Preview a 名片快手 backup](#optional-inputs-名片快手-backups-and-line). Use `--apply` to accept current suggestions. Options include `--use-creation-date`, `--all-categories` or repeated `--category <name>`, and `--long-notes omit-background` or `--long-notes skip`. This command also accepts `--data <dir>`. |
| `line status`, `line check` | [LINE setup](#line-entry). Use `status` for local settings and `check` to contact LINE. Both accept `--json`. |
| `line rich-menu status`, `line rich-menu create`, `line rich-menu remove` | [Manage your personal menu](#line-entry). On creation, `--target liff` opens it inside LINE. Use `--replace` to replace a link to another tool’s menu. |
| `scan-duplicates` | Waits for the scan to finish. |
| `ai usage [--month YYYY-MM] [--json]` | Defaults to the current month. |
| `ai limits [--json]` | View limits or change them. `--calls` and `--tokens` each accept a nonnegative integer or `clear` to remove that limit. Set `--warning` to an integer from 1 to 100. Use `--clear` alone to remove both limits and reset the warning. |
| `eval <folder> [--concurrency <n>] [--json] [--per-case]` | Runs two cases at a time by default. `--per-case` adds details to the text report. |
| `models status`, `models fetch`, `models calibrate [--json]` | Only calibration supports JSON. |
| `release-check` | Check the latest GitHub release without a running server. Prints one line and exits with 0, or writes an error to stderr and exits with 1. |
| `doctor [--json] [--check-ai]` | The optional AI check may incur charges. |

**Export options.** Filter with `--query` (every word must match, about 200 characters total), `--any`, repeatable `--tag`, `--tag-ids`, `--organization`,
`--org-kinds`, `--status`, `--self`, `--followup`, `--face`, `--received-from`, `--received-to`,
`--contacted-from`, `--contacted-to` and `--not-contacted-since`. Use `--sort` for ordering.
With `--ids` (comma-separated, in order), only `--status` and `--self` still filter.
Exports include all pages even with `--limit` (1–200) or `--cursor`.
For vCard, use `--vcard` (3.0/4.0), `--photos`, `--audience` (owner/public), `--layout` (person/identity)
and `--extension` (label/pause/android). Both vCard and Google CSV accept `--prefer` (local/latin).

**Import preview.** `mynetwork import <file>` counts roles across the whole file, grouped by whether they match
an existing organization by name or need a new one. By default, it lists only rows with possible duplicates or
skipped items. Each role gets a line with the title and organization from the file (both scripts when available),
followed by `→ existing organization: <name>` or `→ new organization`. Use `--roles` to list every row. To merge
contacts or choose a different organization, use the web app.

With SQLite, saving in the web app while `mynetwork import <file> --apply` is running may show a message that the database is busy and ask you to try again shortly.

## Configuration

Compose reads `.env` when it creates the container. After changing `MYNETWORK_PUBLIC_URL` in `.env`, run
`docker compose up -d --force-recreate my-network`. The active values in `.env.example` use container paths and network settings.
For Node, set variables in your shell or load a separate file with `node --env-file=.env.node dist/cli/main.js <command>`. Restart the server with the updated settings.

| Variable | Default | Meaning |
|---|---|---|
| `MYNETWORK_BIND` | `127.0.0.1` | Compose host address |
| `MYNETWORK_HOST_PORT` | `8787` | Compose host port |
| `MYNETWORK_HOST` | `127.0.0.1` (`0.0.0.0` in Docker) | Server listen address |
| `MYNETWORK_PORT` | `8787` | Server port |
| `MYNETWORK_WEB_DIR` | `dist/web` if built, otherwise API only (`/app/dist/web` in Docker) | Built web client |
| `MYNETWORK_PUBLIC_URL` | unset | Public HTTPS address for LINE, Google OAuth and stable calendar links. Calendar feeds otherwise use the request origin. |
| `MYNETWORK_TIME_ZONE` | system time zone | IANA zone for dates, reminders and monthly AI quotas. On first install the script defaults to the detected host zone. |
| `MYNETWORK_MAX_UPLOAD_MB` | 25 | Ordinary upload limit per request in MiB (1–200) |
| `MYNETWORK_MAX_RESTORE_MB` | 4096 | Web backup inspection and restore upload limit in MiB (minimum 1) |
| `MYNETWORK_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` or `silent` |
| `MYNETWORK_DATA_PATH` | `./data` (`~/my-network-data` on first install with the script) | Host folder mounted at `/data` |
| `MYNETWORK_CONTAINER_USER` | `node` (UID 1000) | On first install on Linux, the script uses your UID:GID if you set no user and your UID is neither 0 nor 1000. |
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
| `MYNETWORK_SUPABASE_SCHEMA` | `mynetwork` | Postgres schema matching `^[a-z_][a-z0-9_]*$` |
| `MYNETWORK_SUPABASE_BUCKET` | `my-network` | Storage bucket for images |
| `MYNETWORK_SUPABASE_OWNER_EMAIL` | unset | On Supabase, enable Supabase Auth for this address only |
| `MYNETWORK_CONTAINER` | unset (`1` in Docker) | The official image sets this to `1` for proxy gateway detection |
| `MYNETWORK_TRUSTED_PROXIES` | `127.0.0.1,::1` plus default gateways in the official image | Comma-separated IPs or CIDRs trusted for forwarded headers. Replaces the defaults. An empty value trusts no proxies. |
| `MYNETWORK_MASTER_KEY` | unset | 32-byte key in base64. When unset, the server uses `master.key`. |
| `MYNETWORK_TEST_GOOGLE_ORIGIN` | unset | Google emulator tests only. Accepts only `http://127.0.0.1:<digits>`. |
| `MYNETWORK_TEST_RELEASES_ORIGIN` | unset | Release emulator tests only. Accepts only `http://127.0.0.1:<digits>`. |

Keep Compose keys in the git-ignored `.env`. Stored AI keys, Google credentials and the LINE channel secret are encrypted
(AES-256-GCM) with `MYNETWORK_MASTER_KEY` if set, or with `master.key` otherwise. The server and CLI check
the master key before opening or migrating the database. If the key cannot be read or has the wrong
length, startup stops with an error.

## Security

- One owner. Until local setup is complete, each server start prints a new one-time code and invalidates the previous one. After NFKC normalization,
  a passphrase needs at least 10 characters and at most 1,024 UTF-8 bytes. The server stores a scrypt hash
  (N = 2^17). With the Supabase backend and `MYNETWORK_SUPABASE_OWNER_EMAIL` set,
  sign in through Supabase Auth instead. There is no local passphrase setup.
  Sessions are HttpOnly cookies that expire after 30 days idle or 90 days at most.
- <a name="line-security"></a>[LINE sign-in](docs/api.md#line-sign-in-and-linking) is off by default. When it is on, the entry page sends the ID token to your server. The server sends the token and Login channel ID to LINE for verification. See [Opening from LINE and signing in](#line-entry).
- In 15 minutes, browsers without a valid device cookie share a limit of 100 failed sign-ins, with up to 5 per
  IP address. Each recognized browser has its own limit of 10 even when the shared limits are reached.
  LINE sign-in keeps a separate count with the same limits, so trouble on the LINE side never uses up
  ordinary sign-in attempts.
  The server issues a signed device cookie for this limit only when browser setup or sign-in succeeds
  without an `Authorization` header. It lasts 365 days, survives sign-out and passphrase changes, grants no access
  on its own and is invalidated by `mynetwork passphrase reset`.
- Use **Settings → Signed-in devices** to sign out individual devices and **Settings → Passphrase**
  to change your local passphrase.
- Signing out returns all tabs to sign-in and clears unsaved edits, cached personal data and recent searches.
  Unsent captures stay on the device for upload after the next sign-in.
- If your session expires, sign in again in the same tab to continue editing, then press Save again.
  A late failure from the previous session will not sign you out again. Face search keeps its results
  without uploading the photo again. Pending confirmations close, and temporary notifications
  resume for their remaining time. Reloading or closing the tab loses unsaved edits.
  The sign-in address omits search text and AI questions.
- API requests authenticated by session cookie require `Sec-Fetch-Site` to be `same-origin` or `none`,
  except for GET, HEAD and OPTIONS. This includes read-only POSTs. If the header is absent, `Origin` must name
  a recognized host. Bearer-authenticated changes, setup and sign-in skip this origin check.
  Logout checks the origin whenever a session cookie is present, even with a bearer token.
- Downloads, printouts, stored images, calendar feeds, card details and candidates, the dashboard, storage
  statistics and the event stream reject GET and HEAD requests marked `cross-site` or `same-site`. This check allows direct
  navigation and requests without `Sec-Fetch-Site`.
- Every response has a Content Security Policy that blocks framing. PDFs use only this restriction so the browser viewer works.
- Changing the AI provider or server address removes its saved key unless you supply a replacement in the same save.
- The container runs as an unprivileged user, publishes on `127.0.0.1` by default, and stops cleanly on SIGTERM.
- Report a vulnerability privately through GitHub's security advisories for this repository.

## Accessibility

In **Settings → Appearance**, each browser can use a light, dark or system theme and standard, large or extra large text relative to the browser’s default text size.
If you turn on **Reopen where I left off**, this browser alone keeps the last screen, record ID, list filter, sort order and top item ID for 24 hours, without names, notes, search text or pictures, and clears them when you sign out or turn it off.

The web app aims at WCAG 2.2 AA. Playwright checks it on every push to main and every pull request, in Chromium on a
390 × 844 phone and a 1440 × 900 desktop, in Traditional Chinese and English (`test/e2e/a11y-*.spec.ts` and
`test/e2e/a11y2-*.spec.ts`):

- A skip link is the first Tab stop. Tab stays inside the top dialog. Escape closes only that dialog and returns
  focus to what opened it. If that control is gone or hidden, focus moves into the remaining dialog or,
  if none is open, to the page heading. Menus work with the arrow keys.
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
  refused uploads, capture results, the offline banner and AI connection tests. Timed notices count down only while
  in view. They pause on hover or focus and while a dialog is open. Five timed notices show at once. A new one takes
  the place of the oldest one you have already seen, never the one with focus. If you have seen none of them, new
  notices wait their turn, and beyond ten the oldest gives way. The list waits until both the pointer and focus
  leave before scrolling to a new notice. Dismissed update notices stay closed when you change languages.
  Repeated upload deletion notices show a single count. An error notice with a recovery link or an action stays
  until you close it.
- Names match what you see, including the Review count in the navigation and both sides of a two-sided card. The page
  language and each language name carry the right `lang`, and every page has its own title. Form errors are tied to
  their fields, and the chosen AI model is announced in its list.
- Outline corners can be moved by tapping or with the arrow keys, not only by dragging. Reduced motion stops loading
  animations.

Not tested: real screen readers (VoiceOver, TalkBack, NVDA, JAWS), Firefox and Safari, forced colours, text-only zoom,
and the Supabase e-mail sign-in page.

## Performance

We measured release candidate `64137af`. The [full benchmark report](site/src/data/bench.json) contains the
individual samples from `npm run bench -- --strict`. The previous report is in the Git history. The fixture
restore, larger dataset and event-loop delay have separate summaries. The Faces section covers accuracy on two separate public-domain photo sets.

Intel Xeon Gold 6132 (56 logical CPUs) · 499.3 GiB · Linux x64 · Node 24.22.1 · local Postgres

We set `MYNETWORK_BENCH_PG_URL` to a local test database. The suite uses synthetic contacts and cards
and one public-domain portrait for face timings. The benchmark tables show median / p95 after two warm-ups
and ten timed runs (three for imports and backups). With these sample counts, nearest-rank p95 is the longest time.

In-process API times include reading the response and exclude network latency. Remote Supabase adds network round trips.

### Everyday screens, 5000 people

| Median / p95 | SQLite | Postgres |
|---|---:|---:|
| Contact list (`GET /api/people`) | 14.2 / 17.7 ms | 50 / 58 ms |
| Keyword search (`GET /api/people?q=林`) | 6.3 / 6.8 ms | 35.4 / 52.5 ms |
| Person page (`GET /api/people/:id`) | 1.4 / 1.9 ms | 13.1 / 13.3 ms |
| Overview (`GET /api/dashboard`) | 17.3 / 18.8 ms | 65 / 83 ms |

### Cards, pictures and faces

| Measurement | Median / p95 |
|---|---:|
| Card photo outline and perspective correction (`3000×2250 JPEG`) | 579 / 654 ms |
| New card to draft (immediate AI mock), SQLite · Postgres | 518 / 533 ms · 660 / 674 ms |
| Face engine start | 185 / 227 ms |
| Detect and embed 606×800 | 88 / 93 ms |
| Detect and embed 4096×3072 | 226 / 240 ms |
| Digital card SVG | 4.8 / 6.8 ms |
| SVG to PNG, 300 dpi | 54 / 56 ms |
| Card sheet PDF | 278 / 333 ms |
| True-size scan sheet of 10 cards (PDF) | 202 / 206 ms |

The card test covers upload, image preparation, reading and draft creation. A real AI provider adds its own response time. The digital card and PDF rows use SQLite.

### Moving data, 5000 people

| Median / p95 | SQLite | Postgres |
|---|---:|---:|
| Export vCard 3.0 | 406 / 423 ms | 2.1 / 2.2 s |
| Export Google CSV | 753 / 768 ms | 4.0 / 4.2 s |
| Backup ZIP with 50 cards | 2.1 / 2.2 s | 2.9 / 2.9 s |
| Restore ZIP with 50 cards | 2.4 / 2.4 s | 10.7 / 11.1 s |

### Importing vCard 3.0

Each preview used an empty address book. Each apply started from a fresh installation and added every contact as new, without photos.

| Median / p95 | SQLite | Postgres |
|---|---:|---:|
| 1,000 contacts, preview | 90 / 100 ms | 145 / 157 ms |
| 1,000 contacts, apply | 230 / 232 ms | 887 / 906 ms |
| 5,000 contacts, preview | 398 / 503 ms | 669 / 675 ms |
| 5,000 contacts, apply | 1.1 / 1.1 s | 3.7 / 3.8 s |

### 5,000 contacts and 10,000 card records

We ran `node tools/bench/scale.ts` on `64137af` with synthetic contacts and copies of one draft,
setting `MYNETWORK_TEST_PG_URL` for Postgres. Each cell is the median in-process API time for five requests
after one warm-up. Research history used stored versions with three findings each. Queue times cover scheduling only.
No background jobs ran and no AI provider was called. Shared host load can affect the timings.
One-minute load averages recorded after each test ranged from 1.69 to 1.76.

| Request | SQLite | Postgres |
|---|---:|---:|
| Overview | 23.44 ms | 85.82 ms |
| First page of contacts (50 people) | 15.65 ms | 57.33 ms |
| Research history for one card (50 versions) | 2.39 ms | 9.13 ms |
| Queue 2,000 drafts for reading | 73.78 ms | 712.28 ms |
| Queue 10,000 drafts for reading | 338.06 ms | 2840.81 ms |

### Event-loop delay during card processing

We ran `node tools/bench/imaging-delay.ts` on `64137af` with OpenCV in a worker. Each fresh process
normalizes a 3000×2250 JPEG, finds the outline and corrects perspective once without warm-up, then ten more times
in sequence. A 10 ms timer records the longest delay beyond its scheduled interval in each phase. Each column shows
medians from five processes. The main-thread column is a historical summary. Its raw samples are unavailable here.

| Measurement | Main thread (historical) | Worker (`64137af`) |
|---|---:|---:|
| First card, peak delay | 256.9 ms | 39.0 ms |
| Next ten cards, peak delay | 142.7 ms | 40.1 ms |
| Next ten cards, total time | 6.75 s | 6.45 s |

## Development

```sh
npm ci
npm run typecheck && npm run lint && npm test     # strict TypeScript, Biome, Vitest
npm run test:e2e                                   # Playwright, phone 390×844 and desktop 1440×900
npm run bench                                      # set MYNETWORK_BENCH_PG_URL to include Postgres
npm run showcase -- --out shots                    # 19 selected views per language and width
```

- Set `MYNETWORK_E2E_HOLD_FRAMES` to a positive integer (for example, `100`) to hold Playwright animation frames
  until focus moves or that many milliseconds pass (unset or empty disables the switch).
- Put the face models in `./models` before running the showcase.
- For Postgres benchmarks, set `MYNETWORK_BENCH_PG_URL` to a database URL that allows creating and dropping schemas.
- `MYNETWORK_TEST_PG_URL=postgres://…` runs the whole suite on Postgres in throwaway schemas;
  `MYNETWORK_TEST_ANY_ORDER=1` shuffles unordered query results to catch order assumptions.
- `node tools/mock-upstream/main.ts --port 4010` starts the local AI mock on its own.
- The face fixtures in `test/fixtures/faces` are public-domain portraits listed with their sources in
  `SOURCES.md`. The showcase blends three to five of them into each synthetic face and checks with the real model
  that every blend matches none of its sources.

CI runs the Supabase integration tests and the full suite on Supabase Postgres on every push to `main`
and every pull request. To run them locally with Docker, use the commands below. The API and
database ports listen only on `127.0.0.1`.

```sh
npm run test:supabase:up
eval "$(scripts/supabase-test.sh env)"    # Optional for running individual tests with Vitest
npm run test:supabase
npm run test:supabase:down
```

## Current limits

- See [limits and what is not confirmed for 名片快手 backups and LINE](#input-limits).
- Review compares active linked contacts still syncing with Google. Use **Preview import** for unlinked Google contacts.
  Changes to names, organizations, titles, departments, addresses and notes are edited by hand.
- CSV and vCard imports accept up to 20,000 contacts per file. New contacts are saved in batches of up to 400. Merges and
  photos are processed individually. If the connection drops, the current batch finishes and earlier saves
  remain. Preview the file again to identify contacts already saved before retrying.
- Published tests use mock AI providers and public-domain portraits. They do not measure reading accuracy
  with real providers or face accuracy on casual phone snapshots.

## License

[MIT](LICENSE). The face models are distributed under their own licenses, in
[`third_party/opencv_zoo`](third_party/opencv_zoo).
