# HTTP API reference

[繁體中文](api.zh-TW.md)

This reference covers the current `main` branch. See the [installation guide](../README.en.md#quickstart)
for the differences between first-time setup on `main` and the v0.2.0 release image.

**Upgrading a v0.1.0 client**

Include the original values in `base` when editing [tags](#tags) or updating [settings](#settings)
such as preferences, AI connections and face thresholds. Omitting `base` returns 400.
On a 409 conflict, compare the current values with the draft before retrying.
For [card drafts](#cards), send the displayed `cardBase` when previewing or resetting a draft.
Pass the version from the preview when confirming.

Append each path to the server’s base URL (default `http://127.0.0.1:8787`) and replace path parameters such as `:id`.
Send `Authorization: Bearer <token>` for token access. On protected routes and `GET /api/session`, an
`Authorization` header takes precedence over the session cookie, even if the credential is invalid.

Session-authenticated changes and protected POSTs require `Sec-Fetch-Site: same-origin` or `none`.
If absent, `Origin` must name a recognized host. Bearer authentication skips this check. Public logout
reads the session cookie directly and checks the origin whenever that cookie is present, even with a token.
Successful logout clears the session cookie.

For GET and HEAD, `Sec-Fetch-Site: cross-site` or `same-site` triggers 403 `forbidden` with
`error.details.reason` set to `cross_site` on backups, exports (including individual vCards and calendar feeds),
print files, blobs, card details and candidates, dashboard, storage and events. This check allows `same-origin`,
`none` and a missing header. Protected routes check authentication first, so you can receive 401 before this check.

- **public** requires no prior sign-in. Keep the calendar URL private. Its secret filename grants access to the feed.
- **owner** requires the signed-in owner’s browser session. The server refuses both token scopes.
- **read** accepts a read token, a write token or the owner’s session.
  Requests with a read token return corrected Review pairs and counts without changing stored questions or AI usage records, and can update only the token’s last-used time.
- **write** accepts a write token or the owner’s session.

**Request conventions**

Use JSON unless stated otherwise. `?` marks optional fields. Send `{}` for an all-optional body unless the route accepts no body. Routes without listed inputs need only the path and access shown.

- Use lowercase UUIDv7 record IDs. Malformed IDs in ordinary lookups give 404. Browser session IDs use 64 lowercase hexadecimal characters.
- Malformed IDs in contact edits, saved drafts, Google tag selections, import decisions and ID cursors give 400. A blank entry in an export or print ID list also gives 400.
- After validation, invalid `tagIds` or `organizationId` on people and `personId` on cards yield empty pages. Exports skip malformed selections. A malformed or missing scan-sheet card gives 404.
- Expect 409 for stale role IDs during merge or undo, an invalid nonblank `mergeId` (`stale_merge`), an invalid `base.introducerPersonId` or an obsolete unmatched face. A malformed introducer ID gives 400.
- People, organizations, cards and Review accept `limit?` (1–200, default 50) and `cursor?`. Pass `nextCursor` until null. People and organizations use decimal offsets (1–9 digits), cards and Review use UUIDv7.
- With `sort=name`, `GET /api/people` and `GET /api/organizations` return a `group` on each item. The first character of the full name in the preferred script (falling back to the other script) sets the order. Stroke groups such as `{"kind":"strokes","count":4}` come first in ascending order, followed by letters such as `{"kind":"letter","letter":"A"}` from A to Z, then `{"kind":"other"}`. Within a group, names use the preferred collation, with ID breaking ties.
- Each name-sorted page includes `groups` in that order for all filtered matches. For example, `{"key":"s4","group":{"kind":"strokes","count":4},"count":12}` means 12 matches in the four-stroke group. Keys are `s` followed by the stroke count, an uppercase letter or `other`. Other sorts omit both fields.
- Send `from=s4` (or another returned key) to begin at that group’s first item. Continue with `cursor=nextCursor` using the returned offset, which takes precedence if you repeat `from`. An invalid key, a group missing from the filtered results or `from` with any other sort gives 400 `bad_request`.

**Responses**

Success defaults to 200. Application errors use JSON, for example
`{"error":{"code":"unauthorized","message":"Sign in to continue","details":{"reason":"login_required"}}}`.
`details` is optional. For 403 `forbidden`, check `error.details.reason` for `cross_site` (origin), `read_only_token` (write access needed) or `session_required` (owner session needed).

- 201 returns the created resource or result. With the same `clientKey`, an identical contact replay returns 201 and a capture replay returns 200.
- 202 accepts background work. Waiting-card and tag suggestion queues return 200. MCP notifications also use 202.
- 204 has no body. Google authorization redirects use 302. A matching quoted blob `ETag` gives 304.
- 400 `bad_request`, 401 `unauthorized`, 403 `forbidden`, 404 `not_found`, 409 `conflict` or `not_configured`
- 413 `payload_too_large`, 415 `unsupported_media`, 429 `rate_limited` or `quota_exceeded`
- 500 `internal`, 502 `upstream_failed`, 503 `busy`, 504 `upstream_timeout`
- 400 schema validation errors include `details.issues` with `path` and `message`. On 409, check the code and any reason before retrying.
- 405 on authorized MCP GET or DELETE includes `Allow: POST`.
- 413 may include `details.maxBytes`. Public POSTs allow 16 KiB, except the enabled LINE webhook (128 KiB). Ordinary requests, including MCP, use `MYNETWORK_MAX_UPLOAD_MB` (default 25 MiB). MCP also has a transport limit. Backup uploads and 名片快手 previews have separate limits.
- 415 applies to unsupported media. Send card images, photos and import files as `multipart/form-data`.
- 429 `rate_limited` and 503 `busy` set `Retry-After` when `details.retryAfterSeconds` is numeric. Do not rely on that header for `quota_exceeded`.
- Aborting AI search, single-contact tag suggestions, follow-up wording, AI model listing, connection checks or MCP can produce an empty 499. Disconnected clients may see no response.

A Google Contacts operation can return 503 `busy` with `details.reason` set to `google_busy`. Wait for the current operation to finish. If a busy send exhausts its retries, Google status includes `last.reason` and `last.message`.
Google conflict questions compare the proposed write (`mine`) with `google`. Both may show an unchanged value to identify an entry. Copy `etag` and `hash` from the question when answering.

See [request and response schemas](../src/shared/api.ts) and [error codes](../src/shared/errors.ts).
For `POST /api/mcp` setup and tool permissions, see [API and MCP](../README.en.md#api-and-mcp).

## Session and devices

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/session` | public | Check sign-in status, setup requirements, login method and scope. |
| POST | `/api/setup` | public | Use the one-time code to set the first passphrase and sign in. |
| POST | `/api/login` | public | Start an owner session with a passphrase or Supabase credentials. |
| POST | `/api/logout` | public | End the current browser session and clear its cookie. |
| POST | `/api/passphrase` | owner | Change the local passphrase and sign out other devices. |
| GET | `/api/sessions` | owner | List signed-in browsers and identify the current session. |
| POST | `/api/sessions/revoke-others` | owner | End all other sessions and return the count. |
| DELETE | `/api/sessions/:id` | owner | Sign out one browser session. |
| GET | `/api/tokens` | owner | List token prefixes, scopes, usage and revocation dates. |
| POST | `/api/tokens` | owner | Create a named token and return its full value once. |
| POST | `/api/tokens/:id/revoke` | owner | Disable a token and keep it in the list. |
| DELETE | `/api/tokens/:id` | owner | Remove a revoked token from the list. |

**Requests**

- `GET /api/session`, setup and login return `authenticated`, `setupRequired`, `loginMethod`, `passphraseMinLength`, `via` and `scope`.
- On `main`, private setup links and terminal QR codes use `/setup#code=XXXX-XXXX-XXXX`. The fragment stays in the browser during navigation. The web app removes it from the address bar, then sends the code in the JSON body of `POST /api/setup` when you submit the passphrase. Keep the link and code private. After a reload, reopen the link or enter the code manually. A restart invalidates the previous code.
- Setup takes `{code, passphrase}` (trimmed `code` 1–64 Unicode code points). Login takes `{passphrase, email?}`. For Supabase, supply `email` (trimmed, up to 320 code points) and put the password in `passphrase`.
- Successful setup and login set the session cookie. Only requests without `Authorization` also get a signed device cookie for a separate failed sign-in limit.
- Change the passphrase with `{current, next}` (204). Each passphrase or password field accepts 1–2,000 Unicode code points including spaces. New local passphrases need at least 10 characters and at most 1,024 UTF-8 bytes after NFKC normalization.
- Check `error.details.reason` for 401 (`invalid_setup_code` or `invalid_credentials`) and 403 (`wrong_passphrase`).
- 409 `not_configured` can mean `setup_required` or `supabase_login`. Repeating setup gives 409 `conflict` with reason `already_set_up`.
- `POST /api/tokens` takes `{name, scope}` (trimmed name 1–80 UTF-16 code units, `read` or `write`). Save `token` from the 201 response. Deleting a token before revoking it returns 409.
- No body for logout (204), `revoke-others` (returns `ended`), token revocation (returns the token record) or session and token deletion (204).

## People

Contact and organization saves require `baseUpdatedAt` (400 if missing). Use `null` on creation.
For PUT, send the `updatedAt` you loaded. Explicit `null` skips the timestamp check. A shared tag or
organization change can also update the contact’s version. On a stale save (409), keep your draft and
compare it with a fresh GET. The current timestamp is in `details.updatedAt`.

Contact, organization and role merges return `keptId`, `mergedId` and a unique `mergeId`. Use the
absorbed record’s `mergedId` in the unmerge path and send the original `mergeId` in the JSON body.
If the server compares `mergeId` and finds a different merge, it returns 409 `conflict` with reason `stale_merge`, even for the same pair.
For role undo, a stale `baseUpdatedAt` can first trigger 409 with `details.updatedAt`. A GET by an absorbed contact or
organization ID includes `mergeId` when the merge record is available. A duplicate review that merges the pair
returns it as `item.mergeId`.

For example, after a contact merge, POST `{"mergeId":"<mergeId>"}` to `/api/people/<mergedId>/unmerge`.
The same body works for organizations. Role merge and undo also require the person’s `baseUpdatedAt`.
For role undo, send `{"baseUpdatedAt":"<updatedAt>","mergeId":"<mergeId>"}`. For compatibility,
omitting `mergeId` skips the operation check. Contact and organization undo still accept an empty body.

For `POST /api/people`, send `edit`, `baseUpdatedAt: null` and an optional top-level `clientKey`
(string, 8–100 characters after trimming). Generate a fresh opaque key for each new contact.
Retrying with the same key and the same `edit` after schema parsing returns the current contact
(201) without applying the edit again. Object field order is ignored. Array order matters.
If the edit differs or the original fingerprint is missing, the server changes nothing and returns
409 `conflict` with `details.reason` set to `client_key_reused`. Use `details.personId` with
`GET /api/people/:id` to open the saved contact, even after a merge.
The key and fingerprint stay with the record until deletion and survive backup and restore.
Omitting the key creates a separate contact on each request. See the [request schema](../src/shared/edit.ts).

Contact details and edits include bilingual `familyName` and `givenName`. On POST, omitted parts default to blank. On PUT, omitting either key keeps that part in both scripts. Send `{"local":"","latin":""}` for a key to clear it. Exports use the parts for a single script only when both parts are nonempty after trimming and match `name` after NFKC normalization and whitespace folding (local `familygiven` or `family given`, Latin `given family`, `family given` or `family, given`). When a name stays unsplit, including when combining both scripts, Google Contacts CSV puts the full name in `First Name` and leaves `Last Name` blank.

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/people` | read | Search, filter, sort and page through contacts. |
| GET | `/api/people/:id` | read | Get a contact with roles, contact details, tags and notes. |
| GET | `/api/self` | read | Get the owner’s active profile or `null`. |
| POST | `/api/people` | write | Create a contact. |
| PUT | `/api/people/:id` | write | Save changes to a contact and their roles. |
| POST | `/api/people/:id/contacted` | write | Record a contact date and optionally complete a matching reminder. |
| POST | `/api/people/:id/archive` | write | Archive a contact. |
| POST | `/api/people/:id/restore` | write | Restore an archived contact. |
| DELETE | `/api/people/:id` | owner | Delete a contact and keep their cards as drafts unless `deleteCards` is true. Returns 200 with `googleStopped`, the number of other contacts whose live Google links were cleared and stopped. |
| POST | `/api/people/:id/identities/:roleId/merge` | write | Merge another role of this contact into `:roleId`. |
| POST | `/api/people/:id/identities/:roleId/unmerge` | write | Undo a role merge using the absorbed role’s ID. |
| POST | `/api/people/:id/merge` | write | Merge the contact named by `mergedId` into this one. |
| POST | `/api/people/:id/unmerge` | write | Undo a merge using the absorbed contact’s ID. |
| POST | `/api/people/duplicates/scan` | write | Start a background scan for possible duplicates. |
| GET | `/api/people/duplicates/scan` | read | Get the latest scan or select one with the `id` query parameter. |
| POST | `/api/people/duplicates/scan/:id/cancel` | write | Cancel a duplicate scan. |
| POST | `/api/followup/wording` | owner | Request a follow-up wording suggestion from the configured AI provider. |
| POST | `/api/people/:id/tag-suggestions` | write | Ask AI to suggest tags for one contact. |

**Requests**

- `GET /api/people` accepts optional filters. Use `q` (up to 200 Unicode code points after trimming), `organizationId`, comma-separated `tagIds` (all must match, up to 50) or `orgKinds` (up to 8 [kinds](../src/shared/vocab.ts)).
- Every distinct whitespace-separated word in `q` must match. This also applies to filtered exports.
- `any` matches every comma-separated group (up to 8). Separate alternatives within each group with a vertical bar (`%7C`), up to 8 terms of 80 characters each.
- `status` (active, archived), `self` (exclude, include, only), `followup` (any, due, scheduled), `face` (any, with, without) and `sort` (name, recent, added, last_contacted, followup) default to the first choice. `added` sorts by creation time, newest first, then by name and ID. `recent` uses the last update time.
- Use `YYYY-MM-DD`. Both ranges include their endpoints (`receivedFrom` to `receivedTo` for confirmed cards and `contactedFrom` to `contactedTo` for last contact). `notContactedSince` matches contacts with no contact date or a date before the cutoff.
- `GET /api/people/:id` can include `introducerCounts` and `googleStoppedResourceName` for owners only. Owners also see `googleSyncCleared` for a stopped contact, true if its sync record was cleared and false for an ordinary stop. `GET /api/self` wraps the active profile in `person` and returns `{"person":null}` if absent.
- POST (201) and PUT take `{edit, baseUpdatedAt}`. Only POST uses `clientKey?`. Both return contact details. Send the [full edit](../src/shared/edit.ts) on PUT. Omitted rows are removed.
- `edit` needs `name:{local,latin}`, `reading`, `nickname`, `note`, `isSelf`, `lastContactedDate`, `nextFollowupDate`, `nextFollowupNote`, `avatarFaceId`, `identities` (up to 100), `contacts` (100) and `tags`.
- For POST and PUT, include `edit.tags[i].selectedId` (the vocabulary UUID) with the exact `name` and `category` shown when the owner picked a tag. The server links that ID only if both still match. A rename, category change, combination or deletion returns 409 `conflict` without saving anything or creating a tag. `error.details` includes `reason: "selected_tag_changed"`, `tagId`, the submitted `name` and `stored` (current `id`, `name` and `category`, or `null` if gone). Review the updated choice or remove the missing one, then submit again. Omit `selectedId` for typed names. These still match within the category by exact spelling, then the oldest normalized match, creating a tag if none matches.
- Before checking capacity, contact saves and card preview and confirmation reject names containing only symbols or punctuation with 400 `bad_request`. The path in `error.details.issues` identifies the field, for example `edit.tags.0.name` or `draft.tags.0.name`.
- POST and PUT return 409 `conflict` with reason `tag_limit` if a new link would leave more than 200 distinct tags, even when replacing another tag. GET returns all tags. PUT can keep or remove tags on a restored contact above the limit.
- Each role needs `id`, `organizationId`, `organization`, `organizationKind`, `department`, `isPrimary`, `isCurrent`, `startDate`, `endDate`, `note`, `titles` (up to 50), `contacts` (100) and `cardIds` (500).
- Titles use `{id, title, isCurrent}`. Use `{local, latin}` for organization, department and title. Send `null` for new row IDs and absent dates or avatar, and empty strings or arrays for unused text or lists.
- Contact details use `{id, kind, label, value, valueLatin, extension, isPrimary, status}` (active or retired). Tags use `{name, category, source}` (user or ai).
- Include at least a name, nickname, organization or contact detail. A second self profile gives 409 with `details.personId`.
- `contacted` accepts an empty body or `{date?, followup?}`. A missing or `null` date means today. Only a matching `followup:{date,note}` clears a reminder (note up to 2,000 characters).
- Archive and restore need no body and return contact details. Restoring a second active self profile gives 409 (`multiple_self_profiles`).
- DELETE accepts an empty body or `{deleteCards?}` (default `false`). Success always returns 200 with a JSON count, for example `{"googleStopped":2}` for two affected contacts or `{"googleStopped":0}` for none. Copies saved for undo do not count. Deletion clears the contact ID from tag suggestion and background research jobs, cancels pending requests for that contact and discards late answers. It cannot recall requests already sent to an AI provider.
- Merge contacts with `{mergedId}`. Undo with `{mergeId?}` or no body. On 409 with reason `later_person_merge` or `later_role_merge`, undo the later merge first.
- If either contact would exceed an editing limit after undo, `POST /api/people/:id/unmerge` rolls back and returns 400 `bad_request`. `error.details` includes `reason: "person_merge_limit"`, `operation: "undo"`, `field` and `limit` (for example, `roleContacts` at 100 or `titles` at 50). Edit the merged contact to make room, then retry with the same `mergeId`.
- Other undo conflicts include `not_merged`, `missing_merge` and `merge_mismatch`. Google deletion can also block undo (`google_delete_in_progress` or `google_delete_unconfirmed`).
- Role merge and undo require the same fields plus the contact’s nonblank `baseUpdatedAt`. Extra fields give 400, a stale timestamp gives 409.
- If a role undo would create a 101st role, it rolls back and returns 400 `bad_request` with `error.details` set to `{ "reason": "person_merge_limit", "operation": "undo", "field": "identities", "limit": 100 }`. Make room without changing the merged role or its position. Retry with the original `mergeId` and the contact’s new `updatedAt` as `baseUpdatedAt`.
- Both return `updatedAt`, `organizationsDiffer` and `organizationMerge` alongside the IDs. Merges over the editing limits give 400 (`person_merge_limit` or `role_limit`).
- Start or join a duplicate scan (202) or cancel by ID without a body. GET accepts `id?` and returns the specified scan, or the latest scan (possibly `null`) if omitted.
- POST `/api/followup/wording` accepts only JSON `{language, subject, message}`. Use `zh-TW` or `en`. After trimming, the subject must contain 0–200 UTF-16 code units and the message 1–4,000. Neither string may contain NUL. Invalid requests return 400 `bad_request`. Cross-site requests and API tokens are refused (403).
- The server checks the switch first (409 `not_configured`, `details.reason` of `wording_off`), then the provider (409 `not_configured`, `details.feature` of `followup_wording`) and monthly limits (429 `quota_exceeded`). The browser pins the confirmed provider with the optional `X-AI-Destination` header, computed as `encodeURIComponent(JSON.stringify([provider, baseUrl]))`. A mismatch returns 409 `conflict` with reason `destination_changed` before quota reservation.
- Only the trimmed text and letter language go to the provider. No contact lookup, signature, images or search tools are involved. One call counts under `letter`, including a possible retry within 45 seconds. Only usage metadata is stored. Success returns only `{subject, message}`. Invalid JSON, missing or extra fields, incorrect types, a blank message, NUL or either length limit exceeded return 502 `upstream_failed` with reason `malformed`. Other provider failures return 502 `upstream_failed`, 429 `rate_limited` or 504 `upstream_timeout`.
- `tag-suggestions` needs no body and returns `personId`, nullable `reviewItemId` and `tags`. An archived contact gives 409. Suggestions require an AI provider (409 `not_configured`).

## Cards

| Method | Path | Access | What it does |
|---|---|---|---|
| POST | `/api/cards` | write | Upload `front` as multipart form data. You can include a complete `draft` and prepared pictures. |
| GET | `/api/cards` | read | Page through cards by keyword, status or contact. |
| GET | `/api/cards/:id/neighbours` | read | Get the previous and next card IDs with the same keyword, status and contact filters. |
| GET | `/api/cards/:id` | read | Get images, draft, extraction, codes, photos and possible matches. |
| PUT | `/api/cards/:id/draft` | write | Save the working draft. |
| DELETE | `/api/cards/:id/draft` | owner | Restore imported fields, the AI reading, QR data or a blank draft, in that order. `?to=reading` uses only the stored AI reading (409 `no_reading` if absent). Neither sends data to a provider. |
| PUT | `/api/cards/:id/relationship` | write | Save when and how you received the card. |
| PUT | `/api/cards/:id/sides/:side` | owner | Add or replace a front or back image using the multipart `image` field. |
| DELETE | `/api/cards/:id/sides/back` | owner | Remove the back image. |
| POST | `/api/cards/:id/sides/:side/adjust` | write | Adjust the crop and rotation of one side. |
| POST | `/api/cards/:id/sides/:side/undo-adjust` | owner | Undo the last outline change on one side. |
| GET | `/api/cards/:id/sides/:side/enhanced` | read | View the current crop with normalized levels and light sharpening. |
| POST | `/api/cards/:id/reprocess` | write | Request a reading. The first read of a card with supplied fields and any request with `replaceDraft: true` require an owner session. |
| POST | `/api/cards/readings/compare` | owner | Queue a fresh reading of 1–6 saved cards for comparison. |
| GET | `/api/cards/readings/compare/:comparisonId` | read | Get temporary differences and edit versions in request order. |
| POST | `/api/cards/read-waiting` | write | Queue skipped readings and optionally retry failed ones. |
| GET | `/api/cards/:id/candidates` | read | List possible cardholders and the evidence for each match. |
| POST | `/api/cards/:id/preview` | read | Preview how confirmation would change a contact. |
| POST | `/api/cards/:id/research` | owner | Queue public background research for a confirmed card (202). |
| GET | `/api/cards/:id/research` | read | List stored versions, newest first. |
| POST | `/api/cards/:id/research/:researchId/accept` | owner | Append selected findings and source URLs to the contact note. |
| POST | `/api/cards/:id/confirm` | write | Confirm the card and link it to a new or existing contact. |
| POST | `/api/cards/:id/detach` | write | Return a card to drafts. `removeAdded` can also remove a contact created solely from it. |
| POST | `/api/cards/:id/archive` | write | Archive a card. |
| POST | `/api/cards/:id/restore` | write | Restore an archived card. |
| DELETE | `/api/cards/:id` | owner | Permanently delete a card. |

**Requests**

- Capture uses multipart `front`, `back?`, `portrait?` (nonempty files), `relationship?` (JSON string) and `clientKey?` (trimmed, 8–100 characters). A new card returns its summary with 201.
- On capture only, if a well-formed `introducerPersonId` matches no person when the upload arrives, the server saves the card with `introducerText` intact, sets `introducerPersonId` to null and includes `introducerCleared: true` in the response. A malformed ID still gives 400. A relationship edit also returns 400 if the person is missing or is the cardholder.
- To supply fields, add a `draft` JSON string containing the complete draft described below. Without it the usual automatic reading applies. The server checks [editor limits](../README.en.md#where-your-data-lives) and rejects oversized values without shortening them.
- With `draft`, you can add a `corners` JSON string with `front`, `back` or both. Each side takes four `{x,y}` points in any order. Use fractions from 0 to 1 of the upright original after EXIF orientation, measured from the top left. The outline must be convex and cover at least 400 square pixels after normalization.
- Optional `frontCropped` and `backCropped` files require `draft` and the corresponding original. The server normalizes these files, strips metadata and uses them for thumbnails, QR codes and face detection. The outline editor starts at the supplied corners or the full frame. Editing the outline, turning or replacing that side generates a fresh crop from the original.
- Malformed JSON, unknown or duplicate parts, invalid draft fields or corners, and missing prerequisites give 400 `bad_request` naming the part. A back outline requires `back`.
- A supplied draft creates an unassigned card with `status: "draft"`, `hasImportDraft: true`, `draftSource: "import"` and `extractionStatus: "not_requested"`. The app prepares the pictures locally and keeps the supplied fields. Processing continues to `ready`. Codes stay visible alongside the draft. Edits change the source to `owner`. Reset without `to` restores the supplied fields.
- No AI reading of that card takes place until the signed-in owner calls this card’s `reprocess` route (tokens get 403 on the first request). Until then, picture changes and `read-waiting` skip AI reading. The first reading keeps the draft even with `replaceDraft: true`. Later picture changes can trigger another reading. After confirmation, separate requests for public research or tag suggestions can send saved contact and role details without any prior AI reading.
- When filling a draft from a QR code alone, the server does not guess how to split a single mixed-script vCard `FN` into local and Latin name fields. This can also affect a digital card PNG uploaded back into the app. If no separate names are available, check `codes[].text` and supply the missing names in the draft before confirmation.
- Each plain-text QR code (`kind: "text"`) allows up to 500 UTF-16 code units before whitespace cleanup. Longer text is left out in full from local draft filling and every AI request, including late readings and comparisons. The photos still go to the provider as usual. There is no extra call. This limit does not apply to vCards or URLs.
- Card details retain the full original in `codes[].text`. A structured QR code that exceeds a reading limit is omitted whole from local filling and the decoded hints sent to the provider. If merging an otherwise valid code would exceed a limit, only that code is left out of the result. The reading and other codes remain usable.
- Match `codeId` to `codes[].id` in `extraction.omittedQrCodes`, or in the card’s top-level `omittedQrCodes` for local checks while a reading is pending, skipped or failed. Match the current code IDs because a previous reading can remain after a retake. Completed comparisons use `items[].omittedQrCodes`. Entries are `{codeId, reason: "text_too_long", limit: 500}` for plain text or `{codeId, reason: "field_too_long", field, limit}` for structured data.
- If a normalized value or list exceeds its limit, the entire AI answer fails with `upstream_failed` and details `{reason: "too_long", field, limit}`. The field identifies the text (UTF-16 code units), list (entries) or whole draft (`draftBytes`, compact UTF-8 JSON bytes). Card details show `extractionStatus: "failed"` and, for example, `extractionError: "upstream_failed/too_long: name > 500"`. The call counts once. There is no automatic retry, and the previous draft, pictures and codes stay intact.
- Use `DELETE /api/cards/:id/draft?to=reading` to replace the draft with the latest finished AI reading (`draftSource: "ai"`), or use PUT for individual edits. This works even while another reading waits or runs. Without a stored reading, even a card with QR data returns 409 `conflict` with `error.details.reason` set to `no_reading` and nothing changes. An empty, repeated or unknown `to` gives 400 `bad_request`.
- Without `to`, DELETE restores the supplied fields if present, otherwise the reading, QR data or a blank draft. Both forms require an owner session and a draft card, cancel pending permission to replace the draft and return card details. Neither sends anything to a provider or incurs a charge.
- Card details and `preview` return `cardBase`, an opaque version of the saved card (64 lowercase hexadecimal characters). The web app copies it from the details it displayed into the JSON body of each `preview` and `confirm`, or into the query for either reset, for example `DELETE /api/cards/:id/draft?to=reading&cardBase=<cardBase>`. Keep the original value across edits and role choices. The proposed draft and relationship can differ from the saved ones. The contact still has its own `baseUpdatedAt` check.
- A supplied `cardBase` must match the card ID, saved draft, relationship, picture revision and stored AI reading. Preview checks without writing. Confirmation and reset check again inside the write transaction. A mismatch returns 409 `conflict` with `error.details.cardChanged: true` and saves nothing. Reload and review before retrying. A malformed value (including JSON null) or repeated query parameter gives 400.
- Older clients may omit `cardBase` on each request. An unguarded preview returns the version it read and cannot detect earlier edits. Omitting the value on confirmation or reset skips the card comparison even after a guarded preview. This can overwrite another device’s corrections.
- Retrying with the same key returns the existing summary (200) without comparing images. A deleted capture returns 409 with reason `capture_deleted`.
- List by `personId?` and `status?` (default `active` for all unarchived cards, or `draft`, `confirmed`, `archived`). Candidates come in `items`.
- `GET /api/cards` also accepts `q` (optional, trimmed, up to 200 Unicode code points). Blank means no keyword filter. Every whitespace-separated term must match somewhere on the same card. Search covers names, organizations, departments, titles, contact details and labels, other printed text, note, occasion and introducer text, including unlinked drafts. Case, width and Traditional or Simplified Chinese are folded. Type `%`, `_` and `\` literally. Encode a phone’s leading plus as `%2B`.
- `neighbours` uses the same `q`, `status` and `personId` filters without pagination. In descending ID order (newest first), `{previous, next}` gives the closest matching ID on each side, or `null` on a side with no match. The current card can fall outside the filter. An unknown or permanently deleted card gives 404 `not_found`.
- PUT `draft` takes `{draft, base?}`. A [draft](../src/shared/extraction.ts) contains `person:{name,reading,nickname}`, `identities`, `sharedContacts`, `tags`, `uncertain` and `otherText`.
- Draft roles need `organization`, `organizationKind`, `department`, `titles`, `contacts`, `isPrimary`, and nullable `identityId`, `organizationId` and `historyDecision`.
- PUT `relationship` takes these fields at the top level plus `base?`. Send `receivedDate` (YYYY-MM-DD or null), `occasion` (up to 500 characters), `introducerText` (200), `introducerPersonId` (ID or null) and `note` (4,000).
- For both PUTs, copy the original draft or relationship into `base`. Omit it to skip comparison. `null` gives 400. An identical save changes nothing. A different edit against stale data gives 409. Both return card details.
- Use `front` or `back` for `:side`. PUT a nonempty multipart `image`. Restore archived cards before side changes. Before deleting the back, unlink confirmed faces on that side to avoid 409.
- `adjust` takes clockwise `rotation` (0, 90, 180 or 270 degrees) and `quad` (null keeps the outline).
- To reset, send the four corners of the full original from (0,0) to (width,height) and rotation 0. This counts as a manual adjustment.
- Card details include `images[].undoAdjustmentId` when the last picture change on that side is a reversible `adjust_picture`. Send `undo-adjust` without a body, optionally adding `?change=<undoAdjustmentId>` to guard against a newer adjustment. It restores the prior outline (including null), rotation and method, queues preparation and returns card details. The log entry `undo_adjust_picture` prevents another undo until a new adjustment.
- No reversible change gives 404 `not_found`, including a legacy supplied crop with no saved blob key. A mismatched change ID or a current outline, rotation or method different from the logged result gives 409 `conflict` with `error.details.reason` set to `picture_changed`. Archived cards also refuse changes with 409.
- `enhanced` returns a JPEG with `Cache-Control: private, no-store` and saves nothing. It uses the current stored crop even if a client adds a `crop` query string to refresh the view. A missing crop gives 404 and same-site or cross-site browser requests give 403.
- For a new `quad`, send four `{x,y}` points in stored image pixels. The server sorts clockwise from top left and requires a convex outline of at least 400 square pixels.
- Only cards in draft status allow draft edits, resets, reprocessing or confirmation (otherwise 409). For ordinary captures, `reprocess` accepts `{}` or `{replaceDraft: false}` to retry without replacing owner edits. To request replacement, send `{replaceDraft: true, base}` from an owner session. Success returns card details. An edited draft keeps `draftSource: "owner"` until replacement succeeds or you reset it. A retry without replacement cancels pending permission.
- A confirmed read goes only to the destination named in the dialog. For cards created with fields, every `POST /api/cards/:id/reprocess` needs `destination: {provider, baseUrl}` from the displayed AI settings. Use `null` for the default URL. A custom HTTP(S) URL can have up to 2,048 characters and must exclude credentials, query and fragment. Omit the key and model. A missing or changed destination gives 409 `conflict` with `error.details.reason` set to `destination_changed`. Check the refreshed settings and confirm again. A change detected before dispatch returns the card to `not_requested`, including for automatic rereads.
- For **all cards**, `replaceDraft: true` requires the complete displayed `draft` as `base`. A missing or stale base gives 409 `conflict` with `error.details.reason` set to `draft_changed`, without queuing a reading. Reload the card and review it before trying again. The first read of a card created with fields always keeps the draft. Saving a correction or resetting during preparation, while queued or during the provider call cancels replacement. The new reading remains available as `extraction`. Reset returns 409 if the card has already been archived.
- Creating, saving or confirming a draft allows 4 MiB (4,194,304 bytes) of compact UTF-8 JSON. Draft text limits count Unicode code points. Each script of a name, organization, department or title allows 500, reading and nickname 200 each, contact label 100, each contact value 2,000 and extension 20. Allow up to 100 roles, 50 titles and 100 contacts per role, 100 shared contacts, 200 nonblank tags of 60 each, 100 other printed lines (`otherText`) of 4,000 each and 100 uncertainties (`uncertain`) with a path of up to 200 code points and a reason of up to 4,000. Linked role and organization IDs are UUIDv7 or null. Oversize drafts return 400 `bad_request` naming the field. Older drafts still open and can serve as `base` when you shorten them.
- With a supplied draft, an unknown key inside `relationship` gives 400 naming the part and the key. On leaving a supplied crop, a confirmed face stays on its saved thumbnail unless a strong same-model embedding match identifies it in the new picture.
- POST `readings/compare` takes only `{cardIds}` with 1–6 distinct UUIDv7 IDs. It returns 202 `{comparisonId}`. Both routes reject cross-site and same-site browser requests (403). Only an owner session can start a comparison. GET accepts read and write tokens like card details. Missing authentication gives 401, insufficient access gives 403.
- The whole batch is refused before queueing for invalid input or a missing front (400 `bad_request`), a missing card or missing stored front bytes (404 `not_found`), an archived card, a front replaced during the check or missing AI permission (409 `conflict`, reason `not_requested` for an unapproved card). Imported cards require an existing approval for the current provider and URL (409 `conflict`, reason `destination_changed`). No provider gives 409 `not_configured` with reason `no_provider`. Incomplete configuration uses `missing` for the required key, model or endpoint. An invalid destination format gives 400.
- Monthly headroom must cover the set (429 `quota_exceeded`, `which` is `calls` or `tokens`). Actual tokens are unknown until the answer, so preflight checks at least one token per card. Each dispatch checks quota again and counts as one `card_read`. The provider and URL are checked again before sending the same pictures and decoded facts as a normal reading.
- GET returns 200 `{createdAt,items}` in request order. Each item has `cardId` and `status` (`queued`, `running`, `done`, `failed`, or `stale`). A failure includes a short `reason`, such as `auth`, `upstream_timeout`, `quota_exceeded` or `destination_changed`. For `reason: "too_long"`, `details` gives `{field, limit}` and there are no differences to apply. Refresh on a `card` event. Deleted, reassigned, re-confirmed, archived, picture-revised or permission-withdrawn cards give only the ID and `stale`. Deleting a card or erasing its contact removes its reading even if cards are kept. Comparisons expire 24 hours after submission, stay out of native backups and give 404 `not_found` when unknown or expired.
- Completed items include `uncertain` and flat `differences` of `{path,saved,read}` with empty strings for missing values. Paths follow the draft, e.g. `person.name.local`, `identities[0].titles[1].latin` and `sharedContacts[0].value`. Contacts match by kind and normalized value before pairing remaining entries of the same kind. New entries follow saved slots. The two address scripts and extensions compare separately.
- Non-stale items include the current draft as `base` for PUT draft, or `personId`, `baseUpdatedAt` and ordered linked `identityIds` for PUT person. For confirmed cards the saved side uses the current contact, linked roles, current titles and active details. Use the existing edit routes to apply choices. Comparison itself changes no saved details or pictures.
- `read-waiting` takes `{includeFailed}` (boolean) and returns `queued` (200). Only drafts ready and eligible at the start are considered. The monthly quota must cover at least one call and one token per selected card or the request returns 429 `quota_exceeded` before queueing any. Each provider call still checks quota. The count includes only newly queued readings. The server skips drafts edited, confirmed or queued in the meantime. If interrupted, retry to queue the remaining drafts.
- While one `read-waiting` request is queueing cards, another on the same server process and database returns 503 `busy` with `Retry-After: 3`. Wait at least three seconds before retrying. A retry selects the drafts eligible at that time.
- When `read-waiting` or `readings/compare` refuses multiple cards for insufficient quota before queueing, `error.details` adds `selectedCards` (the number of cards) alongside `which` (`calls` or `tokens`), `limit`, `usage` and `resetsAt`. Try fewer cards or raise the limit. One token per card is only a minimum.
- [Preview](../src/shared/confirm.ts) takes `{draft, personId, isSelf, autoLink}`. Set `autoLink` to `true` to match roles by organization. Review the proposed `edit`, `changes` and `questions`.
- `confirm` takes the preview’s `draft`, `personId` and `baseUpdatedAt`, plus `isSelf`, `relationship` and `faceIds` (up to 50 from this card).
- For a new contact set `personId` and `baseUpdatedAt` to null. An existing contact needs a non-null timestamp (400 if null, 409 if stale).
- Confirmation returns `cardId`, `personId`, `created`, `identityIds` and `reviewItemIds`. Reconfirming gives 409 with `details.personId`.
- If adding a tag would leave more than 200 distinct tags, both `preview` and `confirm` return 409 `conflict` with `error.details` containing `reason: "tag_limit"`, `limit: 200` and `atLimit: 1`. The card stays unconfirmed. Both operations preserve all existing tags when the draft adds none, even above the limit.
- `detach` takes `{removeAdded}` (boolean) and returns `personId` and `personRemoved`. Only confirmed cards can be detached (otherwise 409). If detaching would remove the contact while Google Contacts is busy, the request returns 503 `busy` with `details.reason` set to `google_busy`.
- Archive, restore, draft reset and back removal need no body and return updated details. Deleting the card needs no body and returns 204.

### Public background research

- Research needs separate consent. The owner can GET `/api/settings/research` for `{enabled}` (default false) and PUT `{enabled, base: {enabled}}` with the original value in `base`. Both return the saved setting. A successful PUT publishes a `system` event. The usual `base` rules apply, with `research_changed` on conflict. Turning it off blocks new requests and keeps stored versions.
- POST `research` without a body returns `{jobId}`. An unconfirmed or unlinked card or an active job for this card gives 409 `conflict` with reason `research_needs_confirmed_card` or `research_running`. Missing AI settings, disabled consent (`research_off`) or Gemini or OpenAI-compatible settings (`research_unsupported`) give 409 `not_configured`. Monthly call and token limits apply to purpose `research` (429 `quota_exceeded`). All five routes refuse cross-site requests (403).
- The worker checks consent, the destination and the contact details again before dispatch. Claude or OpenAI receives a fixed request for sourced public professional facts and possible namesakes. The only personal data is `query`, with bilingual `name`, `organization` and an array of current `titles` (each value has `local` and `latin`). The first linked role in saved order supplies organization and titles. Without a linked role those fields are empty.
- GET returns `{items}` with an additional `running: true` while this card has a queued or running job. Each version includes a boolean `sameContact`. It is true exactly when the card is confirmed and its linked contact is the subject of that version, following merges. Each version has `id`, `cardId`, increasing per-card `version`, `provider`, `model`, `createdAt`, `query` (null if blocked before dispatch), `status`, nullable `reason`, `findings` and `accepted` (null or accepted indexes). The server publishes a `card` event after saving. Status is `done`, `empty` when the answer contains no cited facts, or `failed` with the error code or reason, including `incomplete` for a pause or cutoff and `research_changed` for a changed query or destination. Each attempt leaves previous versions intact. Native backups include versions and consent. Deleting the card or erasing the person removes the research.
- For both providers, each citation must match a URL from a completed web search in the same response. The server compares the original strings exactly, without trimming or rewriting URLs. Only HTTPS links without credentials are eligible. Claude supplies web search results and OpenAI supplies `action.sources` on completed search calls. Failed calls supply no evidence. The server drops unsupported links and paragraphs without an eligible source. If cited facts remain wholly unsupported, the version is `failed` with reason `incomplete`.
- A version allows 12 findings (`facts`). Each finding has `text` of up to 1,000 UTF-16 code units (`fact`) after removing citation markers and trimming surrounding whitespace, plus 1–5 distinct `sources` by URL. Each source has a `url` and `title` of up to 2,048 units each. Parsing allows 512 total list entries (`entries`) and 65,536 units of answer text (`text`). Exceeding any limit rejects the entire answer. GET returns `status: "failed"`, `reason: "incomplete"`, empty `findings` and a `limit` field naming the bound (`facts`, `fact`, `sources`, `url`, `title`, `entries` or `text`). Usage counts once.
- `accepted` records which findings were added before. Editing or removing the text in the note preserves this history. Repeating the request never restores removed text. The owner can copy the finding and its URLs for reuse.
- POST `accept` with `{findings: [0, 2]}` (1–12 zero-based indexes). Only new selections are appended as one dated block in the saved language with source URLs. Success returns `{personId, accepted}` (200). Invalid indexes or exceeding the 20,000-character note limit (`research_note_full`) give 400. A missing version on that card gives 404. Unfinished or empty versions (`research_not_done`), a version with `sameContact: false` (including detached or unconfirmed cards, `research_changed`) or only previously accepted selections (`research_accepted`) give 409 `conflict`. Errors leave the note unchanged.

## Faces and photos

| Method | Path | Access | What it does |
|---|---|---|---|
| POST | `/api/people/:id/photos` | write | Upload a multipart `photo` and get face match suggestions. |
| GET | `/api/photos/:id` | read | Get photo metadata and detected faces. |
| DELETE | `/api/photos/:id` | owner | Delete a photo and its faces. |
| GET | `/api/cards/:id/faces` | read | Get photos linked to a card and faces printed on it. |
| DELETE | `/api/faces/:id/unmatched` | owner | Remove an unmatched face while keeping the source image. |
| POST | `/api/faces/:id/assign` | write | Link a face to a contact. |
| POST | `/api/faces/:id/unassign` | write | Unlink a face from its contact; with `rejectPersonId`, also rule that contact out and return new suggestions. |
| POST | `/api/faces/:id/reject` | write | Rule out specified contacts as matches for a face. |
| PUT | `/api/people/:id/avatar` | write | Set the contact’s avatar to a face or clear it with `null`. |
| POST | `/api/people/find-by-face` | read | Find possible matches in a multipart `photo` without saving it. |
| GET | `/api/blobs/:sha` | read | Fetch stored bytes by SHA-256, with conditional requests via `If-None-Match`. |

**Requests**

- Upload and face search take a nonempty multipart `photo`. Upload returns `photo` and `suggestions` (201). Search returns `faces` with candidates.
- `assign` takes `{personId}` and `reject` takes `{personIds}` (1–50). Both return 204. Rejecting the confirmed person gives 409. Unassign first.
- `unassign` accepts no body or `{}` (204). Send `{rejectPersonId}` to also reject that match and get `faceId` and `candidates` (200). A changed assignment gives 409.
- PUT `avatar` takes `{faceId}` for a confirmed face of this person. Send `{"faceId":null}` to return to automatic selection (204).
- Deleting a photo or unmatched face needs no body (204). Face search and unmatched removal require loaded models (409 `not_configured`).
- For blobs, `:sha` takes 64 lowercase hexadecimal characters. Copy the quoted `ETag` into `If-None-Match` for 304 on a match.

## Organizations

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/organizations` | read | Filter organizations by keyword or kind and page through results. |
| GET | `/api/organizations/:id` | read | Get an organization and its members. |
| POST | `/api/organizations` | write | Create an organization. |
| PUT | `/api/organizations/:id` | write | Update an organization’s name, kind, website and note. |
| DELETE | `/api/organizations/:id` | owner | Delete an unused organization with no merged records. |
| POST | `/api/organizations/:id/merge` | write | Merge the organization named by `mergedId` into this one. |
| POST | `/api/organizations/:id/unmerge` | write | Undo a merge using the absorbed organization’s ID. |

**Requests**

- List with `q?` (trimmed, up to 200 Unicode code points), `kind?` and `sort?` (default `people`, or `name`, `recent`).
- POST (201) and PUT return details. Send `name:{local,latin}` (up to 500 characters each, at least one nonblank), [`kind`](../src/shared/vocab.ts), `website` (500), `note` (4,000) and `baseUpdatedAt`.
- Use `baseUpdatedAt: null` on creation. PUT compares the original `updatedAt` unless you send null. Omission gives 400. A stale save gives 409 with `details.updatedAt`. A name clash gives 409 with `details.organizationId`.
- Merge with `{mergedId}`. Undo with `{mergeId?}` or no body. On 409 with reason `organization_merged_again`, undo the later merge first.
- Undo can also fail with 409 if history is missing (`missing_merge`, `organization_assignments_unknown`), roles changed (`organization_role_changed`) or a name would be lost (`organization_name_required`).
- DELETE needs no body (204). Linked roles or merged records give 409.

## Tags

For `PUT /api/tags/:id`, send the new `name` and `category` with the original pair from `GET /api/tags`,
for example `{"name":"Optics","category":"industry","base":{"name":"Lens","category":"custom"}}`.
A missing or malformed `base` returns 400 `bad_request`. Unless `base` is `null`, it must contain a string `name` and a valid `category`.
Both values must match exactly. A mismatch returns 409 `conflict` without saving.
`error.details.reason` is `tag_changed` and `error.details.stored` contains the current `id`, `name` and
`category`. Compare them with the draft before retrying with the returned name and category as `base`.
Explicit `base: null` skips the check, like an organization
update with `baseUpdatedAt: null`. Creating a tag still takes just `name` and `category`.

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/tags` | read | List tags, categories and contact counts. |
| POST | `/api/tags` | write | Create a tag in a category. |
| PUT | `/api/tags/:id` | write | Change a tag’s name or category. |
| DELETE | `/api/tags/:id` | owner | Delete a tag. |
| POST | `/api/tags/:id/merge` | owner | Merge another tag into this one. |
| POST | `/api/tags/bulk` | write | Add or remove one tag across multiple contacts. |
| POST | `/api/tags/suggestions` | write | Queue AI tag suggestions for selected contacts. |
| GET | `/api/tags/suggestions` | read | Get pending and failed counts and recent errors. |
| DELETE | `/api/tags/suggestions/failed` | write | Clear failed suggestion jobs and return the count. |

**Requests**

- POST (201) and PUT take a trimmed `name` (1–60 characters) and `category` (industry, function, region, expertise, relationship or custom). PUT also requires `base`. A name clash in the category gives 409 with `details.tagId`.
- Merge takes `{mergedId}` and returns the kept tag. DELETE a tag without a body (204).
- `bulk` takes `personIds` (1–500), `tag:{name,category}` and `action` (`add` or `remove`). It returns `tag` and the affected IDs in `changed`. Merged contacts give 409.
- If an addition would exceed 200 tags for any contact, the whole request fails with 409 `conflict`. `error.details` contains `reason: "tag_limit"`, `limit` (200) and `atLimit` (the number of distinct contacts that would exceed it). Contacts who already have the tag do not count. Removals still work at the limit.
- POST `suggestions` takes `{personIds}` (1–200) and returns `queued`, `alreadyQueued` and `skipped` (200). Missing AI configuration gives 409 `not_configured`.
- GET `suggestions` returns `waiting` and `failedCount` (active contacts whose latest request failed). `failed` lists up to 50 of those errors, newest request first. DELETE `suggestions/failed` needs no body and returns `cleared`.

## Review

Only the owner’s session can list or answer `google_update`, `google_conflict`, `google_deleted` and `google_merged` questions.
Both token scopes omit them before paging, including when filtering by Google kind or browsing resolved questions.
Tokens receive no Google resource names or Google-side values. Review and dashboard counts, including MCP counts,
still include Google questions.

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/review` | read | List review questions with context, filtered by status or kind. |
| POST | `/api/review/:id/answer` | write | Answer a review question. Only the owner can answer Google questions. |

**Requests**

- List by `status?` (default `open`, or `resolved`, `dismissed`) and `kind?` (a [question kind](../src/shared/vocab.ts) or `google` for all five Google kinds).
- Each [answer](../src/shared/review-answer.ts) requires `action` and returns `item` and nullable `personId`. The server rechecks the question under the write lock. Reload on 409 if it changed or was already answered.
- Use `dismiss` for any non-Google question. For a card duplicate, dismiss or confirm the card. For `duplicate_role`, dismiss or use the role merge route.
- For a duplicate pair, `merge` requires `keepPersonId` and a new merge returns `keptId`, `mergedId` and `item.mergeId`. Both `different` and `dismiss` keep the pair separate.
- For `field_uncertain` use `checked`. For `face_match` use `assign_face` with `personId` or `reject_face` to reject all offered matches.
- For `tag_suggestion` use `accept_tags` with `tags` (up to 50 offered `{name, category}` pairs). For `title_history` use the same action name with `decision` (`card_is_newer`, `card_is_older` or `keep_all`).
- If `accept_tags` would exceed 200 tags, the server returns 409 `conflict` with reason `tag_limit`. No tags are added and the question stays open.
- Use the Google question kind as `action`. For `google_conflict` send `etag`, `hash` and `decision` (`send_mine`, `keep_google`, `take_google` or `later`).
- For `google_merged` send `hash` and `decision` (`delete`, `keep` or `later`).

Each review item, including the `item` returned after an answer, has a top-level `revision`. The server derives this opaque string from the stored question. Refreshing an unchanged question preserves it.
Copy the displayed item’s `revision` into the answer for `checked`, `assign_face`, `reject_face`, `accept_tags`, `title_history` or a non-pair `dismiss`. Duplicate pairs and Google questions keep their own checks.
If the question is gone or its revision differs under the write lock, the server returns 409 `conflict` with `error.details.reason` set to `review_changed`. Reload `GET /api/review` and ask the owner to decide again.

For an open `title_history` question, `revision` also covers the current comparison. The list and the locked answer compare the printed block with the current organization, department and titles. They show the received date of this card and the latest received date among other cards linked to the role. If the comparison has changed, the server refuses the answer with the same 409 and writes nothing. One reload shows the current comparison and its revision.

With `revision`, `card_is_newer` marks the titles listed in `notOnCard` as past and uses the printed department only if the comparison shows a department difference. `card_is_older` marks the titles listed in `added` as past. An entry with an empty `id` on either side is shown for context and stays unchanged. `keep_all` leaves the contact unchanged. The closed item records the comparison shown.

If the person, role or link between the role and this card is gone, the list shows the saved question. An answer dismisses it without editing the contact. With `revision` this returns 409 `review_changed`. Without `revision` it returns the dismissed item, including when the card link was removed.

Otherwise, omitting `revision` keeps the original behavior. The server checks for changes to the question only during the request. A missing question returns 404 `not_found`. Title decisions use the stored payload. A delayed `card_is_newer` can replace a later department edit and mark a renamed title as past if it still has the stored ID.

For a `duplicate_person` question with `scope: "pair"`, send both IDs from `payload.personIds` in `personIds` (either order) with `merge`, `different` or `dismiss`.
The server follows merges before checking both IDs, including for questions from older backups. If the pair has changed, it returns 409 `conflict` and changes nothing. Reload `GET /api/review` to see the current pair.
Only pair answers accept `personIds`. Omit it to use the current pair. If a merge without this guard races another merge of the same pair into the same contact, it can return that contact without a new `mergeId`.

For `google_update`, send the question’s `etag`, `hash` and a `decision` of `take_google`, `keep_mine` or `later`.
Before a contact update, `send_mine` and `keep_mine` recheck the person, link and question after checking labels. A change returns 409 `conflict` without sending the update. Reload Review.

Permanent deletion clears the sync record and stops sending for each surviving link that may contain the deleted person’s details. This includes links sent while merged, even after undo. If a legacy link’s contributor list is missing or marked incomplete, any permanent deletion also stops the link and removes its Review previews, even after a successful or refused update or an accepted Google change. Open contact questions for that link close. Google keeps the original contact and its details.
For a cleared record, Send again returns `new` without reading Google. Confirmation removes the local link. The next send creates a new Google contact. Delete the old contact in Google Contacts if you no longer need it.

For `action: "google_deleted"`, send `decision` (`stop` or `recreate`) and the card’s `resourceName`.
If the card contains `mergedWith`, include both its `personId` and `resourceName` in that object.
Otherwise omit `mergedWith`. A mismatch returns 409 and requires a fresh review.

## Search

| Method | Path | Access | What it does |
|---|---|---|---|
| POST | `/api/search/ask` | write | Use AI to turn a question into filters and return matching contacts. |

**Requests**

- `ask` takes `question` (trimmed, 1–500 UTF-16 code units) and `limit?` (1–200, default 50). It returns `query`, `understood`, `fallback` and `people`.
- If AI finds neither a search intent nor narrowing filters, `fallback` is true and the entire question becomes `q`. Over 200 UTF-16 code units, the server asks for a shorter question (400 `bad_request`, reason `ask_fallback_length`). Without a provider the request returns 409 `not_configured`.
- The server rejects the whole interpretation (502 `upstream_failed`) if a keyword exceeds 60 UTF-16 code units (`ask_word_length`), a group has more than 8 distinct alternatives (`ask_alternatives`), there are more than 8 keyword groups (`ask_groups`), more than 50 tag filters (`ask_tags`), or the summary exceeds 300 units (`ask_summary_length`). Whitespace is cleaned first. Empty and overly broad keywords are ignored.
- Both kinds of limit errors include `details.reason` and the numeric `details.limit`. No contact search runs. The AI call has already taken place.

## Dashboard

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/dashboard` | read | Get counts, reminders, recent contacts, drafts and review totals. |

**Requests**

- GET needs no parameters. Read `today`, `counts`, `review`, `followups`, `recentPeople`, `drafts`, `self`, `aiConfigured` and `faceState`.

## Import

| Method | Path | Access | What it does |
|---|---|---|---|
| POST | `/api/import/preview` | write | Upload a vCard or CSV `file` as multipart data to preview contacts, matches and `fileSha256`. |
| POST | `/api/import/apply` | write | Resubmit the file with `fileSha256` and JSON `decisions` to create, skip or merge contacts. |
| POST | `/api/import/report` | write | Recheck up to 500 saved entries as a JSON array. Returns the array in order with missing contacts marked deleted. Stores nothing. |

**Requests**

- Preview and apply take a nonempty multipart `file` and optional `encoding` (`utf-8`, `big5`, `gb18030`, `shift_jis`, `euc-kr`, `utf-16le`, `utf-16be`). Preview returns 413 for more than 20,000 contacts.
- Without an override the server checks the byte order mark, then tries UTF-8 and falls back to Big5. Preview returns `encoding`, `format`, `unmappedColumns`, `contacts` and `fileSha256`.
- Each contact’s `summary.tags` lists the tag names in the order of the source and each entry in `summary.roles` includes a bilingual `department` with `local` and `latin` fields. A Google preview saved by an earlier version can lack both.
- Apply with the original `fileSha256` and the same file and encoding. A mismatch returns 409 even above 20,000 contacts. The upload size limit still applies. Send `decisions` as a JSON string containing an array of up to 20,000 decisions.
- Each decision needs a unique positive integer `position` and `action` (`skip`, `new` or `merge`). Omitted positions are skipped. Merge requires `personId`.
- `new` and `merge` also accept `organizationIds?` in preview role order (up to 100 IDs, use `null` to match by name). Read `created`, `merged`, `skipped`, `failed` and optional `notices` in the report.
- File and Google reports list `{position, personId}` in `created` and `merged`. After permanent deletion, the entry becomes `{position, personId: null, reason: "deleted"}`. Position, order and counts stay the same. File reports are returned directly. Use `/api/import/report` to refresh their entries. A deleted merge target fails that row.

### 名片快手 backup preview

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/import/wallet/preview` | write | Return the current preview or JSON `null` if absent or expired. |
| POST | `/api/import/wallet/preview` | write | Stage one multipart `file` named with a .zip or .json extension and return the first page. |
| GET | `/api/import/wallet/:token/rows` | write | Supply `digest` and optional `cursor` and filter (`only=undecided` or `only=unsaved` with `run`) to read up to 100 rows. |
| GET | `/api/import/wallet/:token/rows/:position/picture` | write | Supply `digest` to read a metadata-free WebP thumbnail up to 480 px. |
| POST | `/api/import/wallet/:token/apply` | write | Supply `digest`, decisions and the reviewed run to start an import (202 with status). |
| GET | `/api/import/wallet/:token/apply` | write | Supply `digest` to read progress and results (200). Add `run` and `cursor` to page failures. |
| DELETE | `/api/import/wallet/:token/apply` | write | Supply `digest` to stop between rows and return status (200, idempotent). |
| DELETE | `/api/import/wallet/:token` | write | Supply `digest` to cancel the preview and remove the upload (204). |

- GET preview refreshes the inactivity deadline and returns the same token, digest and file facts with a fresh first page, even during import.
- Preview runs locally without AI, external lookups or changes to cards and contacts. Each volume stands alone. ZIP previews use `data.json` and ignore the vCard and thumbnails.
- The response includes a random `token`, the file SHA-256 `digest`, `summary`, `categories` with card counts, unknown field counts in `notImported`, `ignoredCount`, up to 100 ignored names in `ignored`, `rows` and `nextCursor` (null at the end). Pass the digest as a query parameter on every request with a token. Use the returned cursor as the next offset and one-based positions for pictures. Responses containing preview data use `Cache-Control: no-store`.
- Each row gives the draft, note, category names, creation date, picture availability and fractional corners, candidates, file peer, field lengths over limits, the `identity` and `content` digests, and `status` (`new`, `alreadyHere`, `deleted`). Both digests are plain SHA-256 values, the same on every installation, so a restored backup still recognizes its imports. `identity` comes from the creation time and the front picture (the fields stand in for the picture when either is missing). `content` covers the fields and both pictures. For an existing capture, `contentMatch` is `same`, `different` or `unknown` if no source digest was saved. A `contactOnly` row can only become a contact or be skipped. The summary counts excluded email drafts and enhanced pictures. The foreign enhancement filter is never applied.
- POST query options default to no received date and no tags. Set `useCreationDate=1` for the creation date in the installation time zone. Repeat `category` for selected names or set `allCategories=1` to propose all as custom tags. When `requiresNoteChoice` is true, preview again with `longNotes=omitBackground` or `longNotes=skip`. This affects only overflowing notes. No choice is assumed and values are never truncated.
- With `only=undecided`, rows with `suggested` equal to `undecided` appear in file order. With `only=unsaved&run=1`, only the unsaved failures from run 1 appear, with current matches. The zero-based `cursor` counts filtered rows, while `position` keeps the original file number. Keep the same filter when passing `nextCursor` and start over when changing filters. The whole-file `summary` includes the count of undecided rows in `summary.undecided`. Any other value or a repeated `only` returns 400 `bad_request` (`wallet_cursor`).
- POST and each GET of rows return a fresh file-wide `summary`. Within one read snapshot, the server matches active people for that page and all rows without pictures, reads their current names, headlines and match reasons, and checks capture keys, card IDs and creation records for the whole file. File peers can be on other pages. Permanent deletion removes a person from later matches and leaves a remembered capture `deleted` with null `cardId` and `contentMatch`. Staging retains no database matches. Thumbnails always come from the uploaded file.
- The previous token, digest and file stay usable until the replacement and its first response are ready. Failure or cancellation before the switch removes only the new upload. An existing picture read can finish after the switch. DELETE, 60 minutes of inactivity or a restart clears the preview. All routes require an owner session or write token (403 for a read token).
- The multipart request must fit both 700 MiB and `MYNETWORK_MAX_RESTORE_MB` (413). The ZIP allows 20,010 entries, 8 MiB of names, 1 GiB expanded including decoded embedded pictures, and a total expansion ratio up to 100 to 1. UTF-8 JSON allows 64 MiB, 5,000 cards and 1,000,000 structural separators (opening brackets, opening braces and commas outside strings). A file may contain up to 1,000,000 nonempty category segments before trimming. Each JPEG, PNG or WebP must fit `MYNETWORK_MAX_UPLOAD_MB` and 80 million pixels.
- A blocked row has `canImport: false`, a `reason` and one count in `summary.blocked`. Reasons are `wallet_empty_contact` (no picture and no name, organization or contact detail after cleaning), `wallet_corners` (invalid crop geometry), `wallet_tag_name` (a selected category such as `---` has no searchable text) and `wallet_field_limit` (see `problems` for field, reason, actual length or item count and limit). For each invalid tag name, `problems` lists the `field`, `reason` and category `name`. Deselect that category and preview again. Other rows remain available.
- Each entry in `warnings` has a `reason`. `wallet_date` keeps the source time but leaves both dates null if the local date fails validation. It does not block the row. `wallet_orientation` uses the whole original, `wallet_cropped_only` identifies a display-only picture and `wallet_long_note` gives the full note length and limit before the note choice. Reconstructed names carry `@wallet_name_order` in `draft.uncertain`. Unplaced parts go into the labelled source note.

Preview failures include `error.details.reason`. Limits use `limit` (upload bytes use `maxBytes`), with `size` or `count` for measured totals where applicable.

- 400 for `wallet_options`, `wallet_cursor`, `wallet_position` or `wallet_cancelled`. Multipart errors use `wallet_form_boundary`, `wallet_form_missing` (no body), `wallet_form_disposition`, `wallet_form_headers`, `wallet_form_multiple`, `wallet_form_body` or `wallet_form_incomplete` (missing or incomplete file field).
- 400 for another app (`wallet_app`), version above 4 (`wallet_version`), invalid UTF-8 or shape (`wallet_shape`), or a repeated JSON key in any one object, even with equal values (`wallet_duplicate_member`). A missing image reference gives `wallet_reference` and a changed picture digest gives `wallet_picture_changed`.
- 400 for content limits (`wallet_cards`, `wallet_json_size`, `wallet_structure`, `wallet_categories`, `wallet_picture_size`, `wallet_expanded`) or ZIP limits (`wallet_zip_entries`, `wallet_zip_names`, `wallet_zip_expanded`, `wallet_zip_ratio`).
- 400 for an unreadable ZIP (`wallet_zip_damaged`), missing or multiple data files (`wallet_zip_manifest`), inconsistent folder (`wallet_zip_folder`), unsafe path or link (`wallet_zip_path`), duplicate or unsupported entry (`wallet_zip_entry`), inconsistent header (`wallet_zip_header`), checksum or size mismatch (`wallet_zip_checksum`) or invalid compressed total (`wallet_zip_compressed`).
- 404 for an absent or expired preview or wrong token or digest (`wallet_missing`) or absent picture (`wallet_no_picture`). 409 while another upload or cleanup is active (`wallet_busy`). 413 for `wallet_upload_size`. 415 for a non-multipart upload (`wallet_multipart`), wrong extension (`wallet_extension`) or unreadable, unsupported or excessive-pixel picture (`wallet_image`). 429 above four simultaneous picture reads (`wallet_readers`).

#### Applying the preview

Pass `?digest=…` on all three requests. Use an owner session or a write token. A read token gets 403.
For example, this request leaves row 2 in Cards, skips row 3 and uses current suggestions elsewhere.

```json
{"expectedRun":0,"rest":"suggested","decisions":[{"position":2,"action":"draft"},{"position":3,"action":"skip"}]}
```

- For an ordinary start, send the `run` you reviewed as `expectedRun` (a nonnegative safe integer). A new preview starts at 0. For compatibility, omitting both run fields means 0, so older clients can start a preview once. For each later start, GET the status from the same apply URL, review the rows again and send that run. For example, send `{"expectedRun":1,"rest":"skip","decisions":[{"position":2,"action":"new"}]}` to deliberately create another contact. To retry unsaved rows, use `retryRun` instead of `expectedRun` as described below. Sending both fields or an invalid number gives 400 `wallet_request`.
- When no import is in progress, a run mismatch returns 409 `wallet_run` without importing or replacing the report. If a start response is lost, GET the same apply URL to check progress or results. The web client checks automatically after a lost reply or a run conflict. If the run changed, it clears the old decisions and shows the latest progress or report. Review the rows again before making new choices. Never attach a newer run to old decisions. If you still cannot tell whether the request succeeded, keep the original run on any resubmission.
- `rest` and `decisions` are required. Use `rest: "skip"` to leave all unlisted rows alone. Each decision needs a unique one-based `position` and an `action`. Either kind of row accepts `skip` and explicit `new` (create a separate person even with matches). With a picture, `new` saves a draft, then confirms the card, creates the contact with any complete family and given name pairs and opens Review questions for uncertain fields in one transaction. A `draft` keeps the card with its supplied fields for manual confirmation. Imports never attach a card to an existing person, update an existing card (even when `contentMatch` is `different`) or ask AI to read it.
- Without a picture, `new` creates only a contact. Only these rows accept `merge` with a required `personId`. Both actions allow `organizationIds` in role order (up to 100 UUIDv7 IDs, null for name matching). As in an ordinary contact import, a merge adds only the note lines the contact does not have yet, so repeating it adds none. The combined contact must fit the edit limits. Pictureless rows have no capture key and are recognized later only through ordinary matching.
- Each preview row has a `suggested` value for now. An earlier `duplicatePosition` counts as a possible match. Applying `rest: "suggested"` checks active contacts again in file order as each row starts, including earlier saves. No match gives `new`. A possible match gives `draft` with a picture or `undecided` without one. An undecided row writes nothing. Review it again and send the reviewed `expectedRun`, an explicit choice and `rest: "skip"`. A picture without a name, organization or contact detail after cleaning always needs a draft. Blocked, long-note skip, existing and deleted rows have a null suggestion and are skipped regardless of decisions. Notes allow 4,000 characters on cards and 20,000 on contacts.
- The server checks the entire request before writing. HTTP 400 gives `error.details.reason` and for individual decisions `position` (null if unavailable). Reasons are `wallet_request` (invalid JSON, rest or decisions array), `wallet_decisions` (over 5,000), `wallet_decision` (invalid shape, action, positive integer, UUIDv7 ID, organization list or missing merge target), `wallet_decision_position` (out of file or repeated), `wallet_contact_draft`, `wallet_card_merge`, `wallet_card_organizations` and `wallet_empty_card` (explicit new without identifying details). A missing preview or wrong token or digest gives 404 `wallet_missing`. HTTP 409 gives `wallet_note_choice` when the long-note choice is pending, `wallet_busy` during replacement or shutdown, and `wallet_applying` for another start, replacement upload or preview deletion during import.
- Status includes `state` (`idle`, `running`, `cancelling`, `done` or `cancelled`), `total`, `processed` and `counts`. Counts are `cardsWithContact`, `cardsWaiting`, `contactsCreated`, `contactsMerged`, `undecided`, `failed` and `skipped` by reason (`decision`, `already_here`, `deleted`, `blocked`, `long_note`). By default the three lists give the first 200 examples each, with full counts above. Each entry has its original `position`. The `waiting` entries add `cardId` and `undecided` adds nothing.
- Each `failed` entry includes a safe `reason`, fixed `message` and last completed `step`. For `unsaved` nothing was saved and there is no link. For `draft`, confirmation failed and no contact was created. Open the saved card using `cardId` to finish confirmation. A failure saving name fields now leaves a draft, too. Older reports can show `confirmed` with a `cardId` when the contact was saved without the separate name fields. Check the card note for those names. Changed picture bytes give `wallet_picture_changed`. Later rows continue. Deleting a contact leaves counts unchanged. A merge into a deleted contact fails that row.
- Status includes `run` (0 before import, then 1, 2, … within this preview), `unsaved` (total unsaved failures), `failureOffset` and `nextFailureCursor` (null at the end). All failures stay in memory up to the 5,000-record file limit. For the next 200 use GET on the same apply URL with e.g. `&run=1&cursor=200`, using the returned run and cursor. Only the `failed` list pages. The offset counts failures from zero through the failure count. Missing, repeated or malformed paging parameters and out-of-range offsets give 400 `wallet_cursor`.
- After completion or cancellation, read `rows` with `only=unsaved` and that positive `run`. Review matches before sending explicit choices, for example `{"retryRun":1,"rest":"skip","decisions":[{"position":203,"action":"new"}]}`. With optional `retryRun`, the server rejects any other rest policy or position outside the unsaved failures (400 `wallet_retry`). A malformed run in the body gives 400 `wallet_request`. A superseded run gives 409 `wallet_run` for paging, review or retry. During import, unsaved review or another start gives 409 `wallet_applying`. No retry is automatic. The next start replaces results, including any failures you left out.
- Closing the browser does not stop the import. Rows and pictures remain readable, and the preview cannot expire during import. A stop or shutdown finishes the current row. The last report stays until the next run or the end of the preview. After a restart, upload again to resume. Saved cards appear as `alreadyHere`.

## Export

An `ids` list exports those people in the order listed. Of the other filters, only `status` and `self` still apply.
IDs that match no contact you can export (unknown, deleted, merged into another contact, malformed, or excluded by
`status` or `self`) are left out without an error, so the file can hold fewer people than you listed. If no contacts match, the vCard file is empty,
CSV contains only headers and JSON contains an empty `people` array. The selection never expands to everyone.

For all four formats, GET and POST with `ids` return the number of distinct IDs left out in the `X-Export-Left-Out` response header.
The value is `0` when all match. Requests without `ids` omit the header. If the final contact count differs from the count
computed before streaming, the download fails. Retry the request to get an updated file and count.

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/export/contacts.vcf` | read | Download contacts as vCards using query filters or comma-separated `ids`. |
| POST | `/api/export/contacts.vcf` | read | Download vCards using JSON filters or an `ids` array. |
| GET | `/api/export/contacts.csv` | read | Download My Network CSV using query filters or comma-separated `ids`. |
| POST | `/api/export/contacts.csv` | read | Download My Network CSV using JSON filters or an `ids` array. |
| GET | `/api/export/google.csv` | read | Download Google Contacts CSV using query filters or comma-separated `ids`. |
| POST | `/api/export/google.csv` | read | Download Google Contacts CSV using JSON filters or an `ids` array. |
| GET | `/api/export/contacts.json` | read | Download contact records as JSON using query filters or comma-separated `ids`. |
| POST | `/api/export/contacts.json` | read | Download contact records as JSON using JSON filters or an `ids` array. |
| GET | `/api/people/:id/contact.vcf` | read | Download a contact’s vCard, defaulting to the owner audience. |
| GET | `/api/people/:id/identities/:identityId/contact.vcf` | read | Download one role’s vCard, defaulting to the public audience. |
| GET | `/api/settings/calendar-feed` | owner | Check whether a subscription exists without revealing the URL. |
| POST | `/api/settings/calendar-feed` | owner | Create or replace the subscription and return its secret URL. |
| DELETE | `/api/settings/calendar-feed` | owner | Revoke the current subscription URL. |
| GET | `/api/calendar/:file` | public | Fetch follow-ups as iCalendar using the secret `.ics` filename from the subscription URL. |

**Requests**

- Use [People](#people) filters in the GET query or a POST JSON object (`{}` for defaults). Pagination does not limit exports. Defaults are `status=active` and `self=exclude`.
- If you use `ids`, send 1–5,000 entries, comma-separated on GET or in an array on POST. Duplicates count toward the limit. The server exports each matching contact once, in the order IDs first appear. Blank entries give 400.
- Bulk and single-person vCards accept `version` (3.0, 4.0), `audience` (owner, public), `layout` (person, identity), `extension` (label, pause, android) and `photos` (string `0` or `1`). Each defaults to the first choice.
- These vCards and Google CSV also accept `prefer` (`local` or `latin`, default `latin` for English and `local` for zh-TW). Role vCards use only `version` and `audience`, defaulting to `3.0` and `public`.
- Calendar settings GET returns `enabled`. POST (201) and DELETE (204) need no body. Save the returned `url` immediately. The feed filename is a 43-character base64url token followed by `.ics`.

## Print

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/print/scan-sheet.pdf` | read | Lay out scanned cards on A4 or Letter PDF sheets. |
| GET | `/api/people/:id/identities/:identityId/card.svg` | read | Render a role’s business card as SVG. |
| GET | `/api/people/:id/identities/:identityId/card.png` | read | Render a role’s business card as PNG at the requested resolution. |
| GET | `/api/people/:id/identities/:identityId/qr.svg` | read | Download only the role’s QR code as SVG. |
| GET | `/api/people/:id/identities/:identityId/qr.png` | read | Download only the role’s QR code as PNG. |
| GET | `/api/people/:id/identities/:identityId/card-sheet.pdf` | read | Lay out copies of one role’s card on a printable PDF sheet. |
| GET | `/api/self/cards` | read | List the owner’s roles and their SVG, PNG and vCard links. |

**Requests**

- All renderings accept `size?` (default `90x54`, or `91x55`, `88.9x50.8`, `85x55`, `85.6x54`). Both PDF sheets accept `paper?` (`A4` or `Letter`, default `A4`) and `cropMarks?` (`1` or `0`, default `1`).
- Scan sheets require `cards` (1–200 comma-separated card IDs). Set `backs?` (default `none`, or `beside`, `duplex`) and `copies?` (1–20, default 1).
- Role cards accept `template?` (classic, modern, minimal), `script?` (both, local, latin) and `photo?` (0, 1), defaulting to the first choice. Use `accent?` in `#RRGGBB` format (default `#1e3a8a`, encode `#` as `%23`).
- Role PDF `count?` is 1–100. Omit it to fill one sheet. Card PNG `dpi?` is 72–1,200 (default 300).
- Role outputs include `X-Card-Qr` (`full`, `none` or `reduced:` followed by omitted groups). Card SVG and PNG also return percent-encoded JSON in `X-Card-Overflow`.
- Both QR images use the same `size` and `script` settings, public vCard, reductions and `X-Card-Qr` as the card. They are black on white with a four-module border and `Cache-Control: no-store`. SVG uses the same `Content-Security-Policy` as the card. If the card reports `none`, both routes return 409 `conflict` with reason `qr_unavailable` and `X-Card-Qr: none`.
- For `qr.png`, `?px=` sets the maximum side in pixels (integer 240–2048, default 1024, invalid values return 400). The actual side rounds down to a whole number of pixels per module.
- `GET /api/self/cards` returns roles in `person.roles`, or `{"person":null}` without an active profile.

## Backup

Keep the ZIP private. The archive itself is unencrypted and includes API token hashes and saved signatures.
The master key encrypts stored AI keys, Google credentials and the LINE channel secret. Keep that key
separately. It is excluded from the archive.

Inspection and restore return 400 `bad_request` when the [expansion limits](../README.en.md#where-your-data-lives)
are exceeded. The reason is `backup_expanded_size` (with `maxBytes`) or `backup_compression_ratio` (with `maxRatio`).

Before streaming a ZIP, GET checks size and entry limits using recorded picture sizes and the
largest possible manifest. Pictures stay uncompressed. Text is compressed only if the running
ratio stays at or below 99 to 1. Exceeding the total uncompressed size returns 400
`bad_request` with reason `backup_expanded_size` and `maxBytes`. Exceeding the entry count, record line,
picture or manifest limit returns 413 `payload_too_large`.
The reasons are `backup_entry_count` (with `limit`), `backup_row_size`, `backup_picture_size` and
`backup_manifest_size` (each size includes `maxBytes`). Preflight runs these same checks without
reserving a snapshot. The download checks the current data again.

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/backup/preflight` | owner | Check download limits without producing a ZIP. Returns 204 with no body on success. Pictures are included unless `photos=0`. |
| GET | `/api/backup` | owner | Download a ZIP backup with pictures by default. Use `photos=0` to omit them. |
| POST | `/api/backup/inspect` | owner | Verify a ZIP on an empty installation and return its manifest, `uploadId` and expiry. |
| POST | `/api/backup/restore` | owner | Restore a ZIP or an inspected `uploadId` into an empty installation. |

**Requests**

- GET accepts `photos?` (default `1`, use `0` to omit pictures). Inspect and restore require an installation with no people, organizations, cards, person photos or faces (otherwise 409).
- Restore returns 409 `conflict` with `error.details.reason` set to `restore_busy` and `error.details.work` naming the queued or running work. Wait for it to finish or cancel it if possible, then retry. This refusal leaves the inspection ID available until expiry. During restore, requests to start a job, upload a card, apply a 名片快手 import or start a backup return the same conflict with `work` set to `restore`. Scheduled checks resume afterwards.
- For either POST, send `application/zip` or a multipart `backup` file. The request limit is `MYNETWORK_MAX_RESTORE_MB` (default 4,096 MiB).
- Inspect returns manifest fields, `uploadId`, `expiresAt` and optional `upgradeTo`. Concurrent inspection gives 409 with reason `backup_inspection_busy`.
- To reuse the latest successful inspection, restore with `application/json` and `{uploadId}` (4,096 bytes maximum). The ID lasts up to 30 minutes. Claiming it consumes it even if restore fails.
- Unknown, used or expired IDs give 404. Only a successful inspection replaces the previous upload. Until the old ID expires, using it returns 404 with reason `backup_replaced`. Restore returns row and file counts and credential clearing flags.

### Scheduled backups

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/settings/scheduled-backups` | owner | Return settings, list and status (200). |
| PUT | `/api/settings/scheduled-backups` | owner | Save settings and return status (200). Disabling keeps files. |
| POST | `/api/settings/scheduled-backups/run` | owner | Back up now and return status (200). Replacing a verified backup requires confirmation. |
| GET | `/api/backup/scheduled/:name` | owner | Download the ZIP attachment (200, no-store). |
| DELETE | `/api/backup/scheduled/:name` | owner | Delete the ZIP and checksum (204). |

- Owner session required. Missing credentials give 401 `unauthorized`. Tokens and cross-site reads give 403 `forbidden`.
- PUT accepts `{enabled, includePhotos, retentionAccepted, base}`. Defaults are off with photos included. Enabling requires explicit consent to one backup per month, keeping the three newest verified months plus the latest complete backup with photos if outside those three (at most four). Without `retentionAccepted: true`, enabling gives 400 `bad_request` (`scheduled_backup_consent`).
- After checking consent, the server compares `base` (the `{enabled, includePhotos}` loaded by the form) with the saved values. A mismatch gives 409 `conflict` with `details.reason` set to `scheduled_backups_changed` and the current values in `details.stored`. Nothing is saved. Send `base: null` to skip the comparison.
- POST accepts an empty body or `{}` if there is no verified backup for `currentPeriod` (YYYY-MM in the installation time zone). Otherwise show the month, size and photo presence and ask before sending `{"replace":{"period":"2026-01","sha256":"…","enabled":true,"includePhotos":false}}`. Use the full 64 lowercase hexadecimal digits from the displayed backup and both saved settings from the same status. A malformed request gives 400 `bad_request`. Missing or stale confirmation, including a changed month, digest, settings or a removed backup, gives 409 `conflict` with `details.reason` set to `scheduled_backup_changed`. Fetch status again and ask again if needed.
- The server checks ZIP bytes against SHA-256. Only verified pairs count toward the newest three or skip an automatic run. The `damaged` array lists months with damaged or incomplete files. The server keeps these separately when repairing the current month, so a month can appear in both lists. Damaged copies cannot be downloaded or deleted through these routes (404). `hasPhotos` indicates actual picture entries, independent of the current setting.
- Status contains `enabled`, `includePhotos`, `currentPeriod`, `damaged`, `backups` (each with `period, name, bytes, sha256, createdAt, hasPhotos, missingPhotos`), optional `nextCheckAt` and optional `lastAttempt` (`at, outcome, code?, message?, reason?, limit?, maxBytes?, missingPhotos?, removed`). Outcome is `ok` or `failed`. The `removed` array lists deleted months. Restoring settings leaves the file list intact.
- Each backup’s `missingPhotos` counts missing picture files listed in its manifest. A positive count means the copy is incomplete, even if `hasPhotos` is true. Deliberately omitting photos gives zero. An incomplete verified copy remains downloadable and skips automatic runs for that month. To replace it after restoring the files, confirm **Back up now**.
- POST refuses to replace a copy with zero missing photos with an incomplete one. It keeps the original files and removes nothing. The response is 409 `conflict` with `details.reason` of `scheduled_backup_incomplete` and the proposed copy’s `details.missingPhotos`. The failed `lastAttempt` carries the same `code`, `reason` and `missingPhotos`.
- Writer limits give 413 `payload_too_large` on POST. Both the error’s `details` and the failed `lastAttempt` give `reason` and the bound, either `backup_entry_count` with `limit` or `backup_row_size`, `backup_picture_size` or `backup_manifest_size` with `maxBytes`. The attempt’s `code` is `payload_too_large`.
- All failed attempts use a fixed English `message`. Other failures have `code` of `internal` and a `reason` of `no_space` (disk full or quota exhausted), `stopped` (server shutdown) or `failed` (other errors, including older records without a reason).
- After an automatic failure other than `stopped`, automatic retries wait 24 hours. `nextCheckAt` still gives the next hourly check. Back up now bypasses the wait.
- Checks start ten minutes after startup and repeat hourly for the current month in the installation time zone. Missed months are skipped. Running while off gives 409 `not_configured` (`scheduled_backup_off`). A busy run or delete gives 409 `conflict` (`scheduled_backup_busy`). Other backup failures give 500 `internal` (`scheduled_backup_failed`).
- Use the exact name `my-network-YYYY-MM.zip`. Invalid names and incomplete or missing pairs give 404 `not_found`. Download first, then use the existing restore flow.

## Google

Google Contacts sync is optional. The integration tests use a local emulator. Confirm the connection,
import and sync behaviour with your own Google account before relying on them.

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/google/status` | read | Check the account, selection, last send and receive (`lastReceive`), conflicts and `stopped` count. The connected account’s `importPreview` includes `count` and the check time `at`. A zero count means there is no preview to open. Owner sessions also receive `stoppedContacts`. Each entry includes `googleSyncCleared`, true if the sync record was cleared. In that case **Send again** makes a new contact on the next send and leaves the old Google contact unchanged. |
| POST | `/api/google/start` | owner | Start Google OAuth with new or saved client credentials. |
| GET | `/api/google/authorize` | owner | Redirect the current session to Google for consent. |
| GET | `/api/google/callback` | owner | Complete Google authorization and redirect to settings. A running send redirects the browser with `authorization=busy`. |
| POST | `/api/google/start-over` | owner | Clear local links and pending creates to start over with the confirmed account. |
| POST | `/api/google/disconnect` | owner | Disconnect the Google account and remove its local refresh token. |
| PUT | `/api/google/options` | owner | Select contacts to send and configure daily sync. Include the [original options](#settings) in `base`. |
| POST | `/api/google/import/preview` | owner | Queue a full read of unlinked contacts. Returns a job `id` (202). |
| GET | `/api/google/import/preview` | owner | Read the current `previewId` and file-import style `contacts` with active duplicate candidates and organization matches. A contact includes `sharedWork: true` when work details will go into personal details because Google lists several organizations. |
| POST | `/api/google/import/apply` | owner | Queue `{previewId, decisions}` using file import decisions. Omitted positions are skipped. Returns a job `id` (202). |
| GET | `/api/google/import/jobs/:id` | owner | Read import job `status`. For `done`, check `cancelled` first. A completed preview returns `count`, including zero. An apply can stop before producing a `report`. When present, the report includes partial results and the job returns `saved` (created plus merged). The report’s `notices` identify changed and already linked rows by position. `person_stopped` means the merge preserved a stopped link. Permanent deletion removes preview candidates and replaces their IDs in saved decisions and report entries with `personId: null, reason: "deleted"`. Submitting a deleted target returns 409 `google_import_stale`. An unsaved queued merge into it fails with the same reason. |
| POST | `/api/google/receive` | owner | Queue a receive for linked contacts. Changes wait in Review. |
| POST | `/api/google/send` | owner | Queue a send to Google Contacts. |
| POST | `/api/google/send-again` | owner | Resume sending for `personId` and `resourceName`. The `outcome` is `resume` to compare changes, `new` for a cleared sync record, or `create` to create a contact on the next send. Use `preview: true` to check without changing the link, then pass the outcome as `expected` to reject changes with 409. |
| POST | `/api/google/cancel` | owner | Request cancellation of a send, receive or import. |

**Requests**

- `status` counts all open Google questions in `conflicts`. Use the current account values for [Google requests](../src/shared/google.ts).
- `start` takes `clientId` (1–1,024 characters) and `clientSecret` (1–4,096), both trimmed, or literal JSON `null` for saved credentials. Disconnect first if already connected (409).
- Open the returned `url` in the same session within 10 minutes. `authorize` takes `state` and redirects to Google (302). `callback` takes `state` and `code` and redirects to `/settings?section=google` on success (302).
- Only `Sec-Fetch-Mode: navigate` turns callback application errors into 302 redirects to those settings with `authorization=busy`, `email` or `failed`. Other clients receive the application error, such as 503 `busy`.
- `start-over` takes `{email, linkEmail, confirmed:true}` (nullable `linkEmail`) and returns 204. A 409 means the accounts changed or no longer differ. `disconnect` needs no body and returns `revoked`.
- PUT `options` takes `tagIds`, boolean `daily` and [`base`](#settings). Set `tagIds` to `null` for all active contacts or pass 1–500 UUIDv7 tag IDs for active contacts with any listed tag. The `base` comparison ignores tag order and duplicates.
- The tag selection limits sends. A full sync reads Google contacts across the account, including unlinked contacts. Review compares active linked contacts still syncing. Use `import/preview` and `import/apply` to add unlinked contacts.
- With `daily: true`, each scheduled run receives first. It skips sending if the receive is cancelled or ultimately fails. The default is `false`.
- POST `import/preview`, `receive` and `send` need no body. Like `import/apply`, they return 202 with `id` and `created`. Poll `import/jobs/:id` for import results.
- GET `import/preview` then POST `import/apply` with `previewId` and [`decisions`](#import) as a JSON array. The job checks positions and requires a preview candidate for each merge. On 409 with reason `google_import_stale`, preview again.
- If you cancel an apply between attempts, the worker uses the connected account’s preview without contacting Google again. Once `done`, a partially saved apply returns `cancelled: true`, `saved` and a `report` with the remaining positions in `skipped`. Cancelling before the first save while queued leaves the preview available and returns only `status` and `cancelled`.
- When the account changes, `status` omits the previous account’s preview count and date from `lastReceive.unlinked` and `lastReceive.fullReadAt`.
- Before creating contacts, `send` counts changed, inactive, unselected or already linked people in `last.skipped`. Only remaining creates count toward `pending`. An empty batch sends no create request.
- Interrupted creates can block `send` with 409. Check Google Contacts for duplicates before explicitly retrying with `?retry=confirmed`.
- `send-again` takes `{personId, resourceName, preview?, expected?}`. Set `preview: true`, then omit `preview` and send the returned `outcome` (`resume`, `create`, or `new`) as `expected`.
- A stale link or mismatched `expected` gives 409. `cancel` needs no body (204).

## Settings

Send all new field values at the top level alongside `base`, which holds the original values shown to the owner.
Copy the fields below from `GET /api/settings`, or `GET /api/google/status` for Google options.

- For `PUT /api/settings/preferences`, copy `preferences` (`language`, `defaultRegion`, `showLocalNumbers`) into `base`. A conflict reports `preferences_changed`.
- For `PUT /api/settings/ai`, copy only `provider`, `model` and `baseUrl` from `ai` into `base`. A conflict reports `ai_changed`.
- For `PUT /api/settings/followup-wording`, copy `followupWording` (`{enabled: false}` by default) into `base` and send the new boolean `enabled`. A conflict reports `wording_changed`. Native backups include this setting.
- For `PUT /api/settings/face`, copy `face` (`suggestThreshold` and `strongThreshold`) into `base`, including when applying a suggestion. A conflict reports `face_changed`.
- For `PUT /api/google/options`, copy `options` into `base`. Include `tagIds` (`null` for all active contacts or a nonempty list of tag IDs) and `daily`. A conflict reports `google_options_changed`.

A missing, incomplete or invalid `base` returns 400 `bad_request`. Explicit `"base": null` skips the comparison.
If any original value has changed, the server saves nothing and returns 409 `conflict`. Check `error.details.reason` and review
`error.details.stored`, which contains the current fields in the same shape as `base`. For a retry, use
`stored` as the new `base` and copy its values for untouched fields.

For AI, send `apiKey` only at the top level. A nonblank string replaces the key, a blank string removes it and
`null` keeps it only for the same provider and server. Neither `base` nor `stored` includes credentials.
Environment-managed AI connections remain read-only.

For `PUT /api/settings/ai/limits`, send all three new values and copy the `limits` object from
`GET /api/settings/ai/usage` into `base`. This request changes only the warning and keeps calls paused.

```json
{
  "monthlyCalls": 0,
  "monthlyTokens": null,
  "warningPercent": 90,
  "base": { "monthlyCalls": 0, "monthlyTokens": null, "warningPercent": 80 }
}
```

Each monthly limit accepts a nonnegative integer or `null` for unlimited use. Zero blocks new calls that count toward quota. Calls already in progress can still finish and incur charges. `warningPercent` is an integer from 1 to 100. A missing or incomplete `base` returns 400
`bad_request`. Scripts can send `"base": null` to replace all three values unconditionally.

Success returns the three saved values. If any original value differs, the server writes nothing
and returns 409 `conflict` with `error.details.reason` set to `limits_changed` and all three current
values in `error.details.stored`. Review the changes before retrying. Use `stored` as the new `base`
and copy its values for any fields you did not edit.

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/settings` | read | Get server `version` and `timeZone`, preferences, LINE and AI configuration, model choices and face recognition settings and status. |
| POST | `/api/settings/release-check` | owner | Check for a newer release on GitHub. No body. |
| GET | `/api/settings/storage` | read | Check database and file locations, usage, free space and the upload limit. |
| PUT | `/api/settings/followup-wording` | owner | Save the independent AI wording switch and return `{enabled}`. |
| GET | `/api/settings/followup-signatures` | read | Return `{ signatures: string[] }` with up to five distinct signatures, newest first. Native backups include this list. A missing row returns `{ "signatures": [] }`. An unreadable row returns 200 `{ "unreadable": true }` without the stored content. |
| POST | `/api/settings/followup-signatures` | owner | Send `{ "text": "…" }`. Trims whitespace, moves a repeat to the front, drops the oldest beyond five and returns the updated list. Empty text or more than 1,000 UTF-16 code units after trimming returns 400 `bad_request`. Unreadable history returns 409 `conflict` with `details.reason` set to `signatures_unreadable`. The stored row stays unchanged. |
| DELETE | `/api/settings/followup-signatures` | owner | Clear all saved signatures and return `{ "signatures": [] }`. This also clears unreadable history. |
| PUT | `/api/settings/preferences` | owner | Set the export and calendar language, default phone region and local number display. |
| GET | `/api/settings/ai/usage` | read | Get monthly usage by purpose and model, limits and recent totals. |
| GET | `/api/settings/research` | owner | Get separate consent for public background research. |
| PUT | `/api/settings/research` | owner | Save research consent with its original value in `base`. |
| PUT | `/api/settings/ai/limits` | owner | Set monthly call and token limits and the warning threshold. |
| PUT | `/api/settings/ai` | owner | Save the AI provider, model, server URL and key settings. |
| POST | `/api/settings/ai/models` | owner | Ask the AI provider for available model IDs. |
| POST | `/api/settings/ai/check` | owner | Test the AI connection and report latency. |
| PUT | `/api/settings/line` | owner | Save LINE channel settings and switches and return the redacted view. |
| POST | `/api/settings/line/check` | owner | Check the saved channel with LINE and store the bot profile. |
| POST | `/api/line/webhook` | public | Receive signed LINE events when enabled. |
| POST | `/api/settings/line/link-code` | owner | Issue a one-time code for the owner's LINE account. |
| DELETE | `/api/settings/line/link` | owner | Remove the webhook link and cancel any pending code. |
| GET | `/api/settings/line/webhook-status` | owner | Get delivery counters and link code status for this server run. |
| DELETE | `/api/settings/line` | owner | Disconnect locally, turn off all switches and return the updated view. |
| POST | `/api/settings/line/rich-menu` | owner | Create and link a rich menu for the linked owner. |
| DELETE | `/api/settings/line/rich-menu` | owner | Remove the saved menu from LINE. |
| POST | `/api/settings/line/rich-menu/check` | owner | Check whether the saved menu exists and is linked. |
| PUT | `/api/settings/face` | owner | Set the similarity thresholds for suggestions and review questions. |
| GET | `/api/settings/face-models` | read | Get model status, download progress and counts of confirmed faces. |
| GET | `/api/settings/face-models/unmatched` | owner | List confirmed faces missing after a rescan and their crop references. |
| POST | `/api/settings/face-models/install` | owner | Start installing face models or join an ongoing download. |
| POST | `/api/settings/face-models/calibration` | owner | Queue a local measurement of matching thresholds on confirmed faces. |
| GET | `/api/settings/face-models/calibration/:id` | read | Get measurement progress and the report when ready. |
| DELETE | `/api/settings/face-models/calibration/:id` | owner | Cancel a measurement job. |

The release check is never automatic. It makes one unauthenticated `GET https://api.github.com/repos/TED-H-com/my-network/releases/latest`
with `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28` and `User-Agent: release-check/1.0` (no cookies or redirects, 10 seconds, 1 MiB).
A 200 response includes `current`, `checkedAt` and `result`. For `newer`, `same` or `ahead` it also includes `latest` with `tag`, `version`, `publishedAt` and `url`.
A GitHub 404 gives `none`. An invalid local version gives `unknown` without a request. Errors are 429 `rate_limited`, 504 `upstream_timeout` and 502 `upstream_failed`.
Nothing is saved. Tests use a local emulator only. `MYNETWORK_TEST_RELEASES_ORIGIN` accepts only `http://127.0.0.1:<digits>`.

**Requests**

- Preferences require `language` (`zh-TW` or `en`) and `defaultRegion` (supported two-letter country code). The boolean `showLocalNumbers` controls local display of valid international numbers from that region. It defaults to `false` when omitted from stored preferences, the request or its `base`. Face settings require `0 ≤ suggestThreshold ≤ strongThreshold ≤ 1`. Both PUTs require `base`.
- GET `ai/usage` accepts only `month?` (`YYYY-MM`, default current month). `months` covers the 12 months ending then. `byPurpose` lists `card_read`, `search`, `tags`, `research`, `letter`, `probe`, `models` and `eval`. Only `models` is exempt from quota. PUT `ai/limits` takes `monthlyCalls`, `monthlyTokens`, `warningPercent` and `base`.
- PUT `ai` requires `provider` (gemini, anthropic, openai, openai-compatible or null), `model` (trimmed, up to 200 characters), `baseUrl` (HTTP or HTTPS URL, empty string or null), `apiKey` (up to 500 characters or null) and `base`.
- Exclude `apiKey`, `hasApiKey` and `fromEnvironment` from `base`. The comparison cannot detect a key-only change. Key reuse ignores scheme and host case and trailing slashes, but preserves path case.
- POST `ai/models` takes `provider` (non-null), `baseUrl` and `apiKey` and returns `provider` and `models`.
- POST `ai/check` accepts those fields plus `model?` or no body for saved settings. It returns `ok`, `provider`, `model` and `latencyMs`.
- For unsaved settings, `apiKey: null` needs the same stored provider and server (otherwise 400). Environment settings take precedence and block AI connection edits with 409.
- POST `face-models/install` or `face-models/calibration` without a body (202). Install returns model status. Calibration returns a job. Poll or cancel by `id` to get `status`, `progress` and nullable `report`.
- Installation in `off` mode and calibration without a ready model return 409 `not_configured`.

### LINE sign-in and linking

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/line` | public | Open LIFF for the menu destination or home. |
| GET | `/line/capture` | public | Open LIFF to add a card. |
| GET | `/line/cards` | public | Open LIFF for cards. |
| GET | `/line/people` | public | Open LIFF for contacts. |
| POST | `/line/session` | public | Verify a LINE ID token and redirect the browser. |
| GET | `/api/settings/line/liff-pending` | owner | Check for a pending identity in this browser. |
| POST | `/api/settings/line/liff-link` | owner | Confirm the pending LINE sign-in account. |
| DELETE | `/api/settings/line/liff-link` | owner | Remove the LINE sign-in link. |

On `/line`, a decoded `liff.state` of exactly `/capture`, `/cards` or `/people` selects that destination. Other values go home. An explicit path takes precedence. Retry and regular sign-in preserve the selection without copying one-time parameters. Regular sign-in is available while the script loads.

Turn on both switches, store both LIFF identifiers and configure the endpoint and `openid` scope in LINE. With either switch off or either ID missing, GET keeps the ordinary web fallback and the public POST returns 404. An owner session gets a 303 directly to the selected page. Otherwise GET returns a separate 200 page that loads LINE’s script and may contact LINE usage measurement. The page is never cached and requires a network connection. Tests use a local emulator only. Confirm hosts and sign-in behavior with a real LINE client.

- The public POST requires a same-origin `application/x-www-form-urlencoded` form with `id_token` and optional `key`. Wrong format or missing token gives 400, origin failure gives 403 `cross_site` and over 16 KiB gives 413.
- The server sends the token and Login channel ID to LINE for verification with a ten-second timeout. A match starts a normal session and redirects with 303 to `/capture`, `/cards` or `/people`. Missing or unknown keys go to `/`. Other outcomes redirect with 303 to `/login?notice=CODE`, adding a URL-encoded `next` for one of those three destinations. Rejection (`line_refused`), a different account (`line_mismatch`) and service or capacity failure (`line_unavailable`) count against a limit of the same size as the ordinary sign-in limit. The two are counted separately: LINE failures never use up passphrase attempts and wrong passphrases never block LINE sign-in. Once the LINE limit is reached, the answer is the same 303 with `line_unavailable` and LINE is not asked.
- With no linked account, `line_pending` starts no session. The server holds up to 100 pending identities in memory for ten minutes each. Signing in again with the same LINE account on the same login channel and LIFF app invalidates the previous ID and restarts the ten minutes without using another slot. A random ID replaces the browser’s `mn_liff_pending` cookie (HttpOnly, SameSite=Lax, path `/api/settings/line`, 600 seconds, same Secure rule as the session).
- After sign-in in that browser, the pending GET returns 200 `{pending: false}` or `{pending: true, name?, tag}`. The server discards the offer if it expired, either switch is off, either identifier changed or an account is already linked.
- Confirm with the JSON body `{"tag": …}` using the UUID from the pending reply. A missing or invalid body, a missing or malformed UUID or any extra field gives 400 and leaves the offer available. A well-formed confirmation consumes the offer. A different UUID, a missing or expired offer, an existing link, either switch off or either identifier changed gives 409 `conflict` with reason `line_changed`.
- The dialog submits immediately even offline and stops waiting after ten seconds. A timeout cannot undo a write the server already accepted. Only the verified user ID is stored. Unlink takes no body. Link and unlink both omit `base`, return 204 and leave the settings version unchanged.

### LINE settings and CLI

LINE starts off. `GET /api/settings` includes `line` for sessions and either token scope. It shows the switches and IDs below,
`version`, `hasSecret`, a `linked` flag inside each of `webhook` and `liff`, `richMenuId` and the last checked
`bot` (`basicId`, `displayName`, or a null profile). It omits secrets and user IDs.
`webhookUrl` and `liffEndpointUrl` append `/api/line/webhook` and `/line` to `MYNETWORK_PUBLIC_URL`.
Both are null with `urlReason` set to `public_url_unset` or `https_required` unless you configure a public HTTPS base without
credentials, query or fragment. Use the webhook URL in the LINE console and `liffEndpointUrl` as the LIFF app’s endpoint URL.

The route tables show origin-root paths. With an HTTPS base such as `https://cards.example.test/app`, the server also accepts
`POST /app/api/line/webhook`, `GET /app/line`, `GET /app/line/capture`, `GET /app/line/cards`, `GET /app/line/people`
and `POST /app/line/session`. The same switches, limits and checks apply. When disabled, the direct prefixed webhook returns 404.
Forward those paths unchanged or strip the prefix from all six, preserving method, query and body. The root routes remain available.
The `/api` namespace is reserved, so prefixes starting with that segment require stripping at the proxy.
LIFF retry, SDK login and form submission stay under the browser’s entry prefix. Regular sign-in, final redirects, assets and other API routes
require the same origin’s root. A prefix-only mount will fail. For browser menus, redirect the three prefixed destinations to their root paths
with the query intact. See [proxy setup](../README.en.md#line-proxy).

PUT accepts this complete shape, with a boolean for each switch.

```json
{"enabled":false,"channelId":"","channelSecret":null,"webhook":{"enabled":false},"liff":{"enabled":false,"loginChannelId":"","liffId":""},"base":{"version":null}}
```

- Both channel IDs accept 1–32 digits. A LIFF ID has 1–32 digits, a hyphen and eight ASCII letters or digits. Empty strings unset IDs. The trimmed secret accepts up to 1,024 characters. Use null to retain it or an empty string to clear it. Changing the channel drops any unreplaced secret, both links, profile and menu ID. Changing either LIFF field drops the login link.
- The master switch needs at least one complete configuration. Webhook needs channel ID and secret (`line_credentials`). LIFF needs both login and LIFF IDs (`line_liff`). Missing prerequisites return 409 `not_configured`. Invalid fields give 400 `bad_request`.
- For PUT and DELETE copy `line.version` into `base.version` (initially null). Explicit `base: null` overrides the comparison. A stale version gives 409 `conflict` with `line_changed` and the current view in `details.stored`. DELETE takes only `{base}` and clears the secret, links, bot and menu ID. Both return 200. Native backups carry encrypted credentials. Another installation or an unreadable secret causes a local disconnect on restore.
- POST check takes no body. This explicit check contacts LINE, even during setup with the master switch off. It sends channel credentials to obtain an in-memory token and uses it to fetch the bot profile. Success returns 200 `{ok, bot, webhookUrl, liffEndpointUrl}`. Missing credentials give 409 `not_configured`. Concurrent replacement gives 409 `line_changed`. LINE failures give 502 `upstream_failed` (reason `auth`, `server` or `malformed`), 429 `rate_limited` or 504 `upstream_timeout`.
- Use `mynetwork line status` for the local view and `mynetwork line check` for the same explicit check. Both accept `--json` and `--data-dir`. Tests use a local emulator only. `MYNETWORK_TEST_LINE_ORIGIN` accepts only `http://127.0.0.1:<digits>`. Real LINE service behavior has not been exercised.

#### Owner’s LINE rich menu

Optional and off by default. Only an explicit menu request contacts LINE. Creation sends LINE the three URLs, menu text and PNG, and uses the linked Messaging API user ID to set a personal menu. It never sets the account default. No cards or contacts are sent. The routes require an owner session. Both API token scopes receive 403.

- The `line` view includes `richMenuId`, `richMenuTarget`, `richMenuLanguage` and `richMenuCreatedAt` (UTC ISO timestamp). All four are null without a menu. Each menu operation returns these fields with 200 on success. They take no `base` and leave `version` unchanged. LINE settings PUT does not set the target.
- POST accepts `{}` or optional `target` (`browser` by default or `liff`) and boolean `replace` (default false). Invalid input returns 400 `bad_request`. Browser buttons open `/capture`, `/cards`, `/people` under the public URL with `?openExternalBrowser=1`. LIFF uses the same paths under `https://liff.line.me/{liffId}` without that parameter. Create again after changing the target or installation language. This links the new menu before deleting the previous saved menu. POST also returns `cleanupFailedId`, normally null. If deletion fails it contains the previous ID and the new menu stays saved.
- POST check takes no body and adds `exists` and `linked` without saving changes. Both are false without a saved menu. DELETE takes no body, unlinks only if the current personal menu matches, and deletes the recorded menus described below. A missing menu counts as removed.
- All three require LINE on, messaging credentials and a linked owner (409 `not_configured` with `line_disabled`, `line_credentials` or `line_owner`). Both targets require the public HTTPS base described above for creation (`public_url_unset` or `https_required`). LIFF also requires its switch and both IDs (`line_menu_liff`).
- All menu operations, including check, share one reservation across HTTP and CLI for this installation. A second request gets 409 `conflict` with `line_menu_busy`, or a nonzero CLI exit. A crashed process leaves a reservation for at most ten minutes.
- Another personal menu requires confirmation (409 `line_menu_replace`). Pass `replace: true` to displace it without deleting it. A token refresh repeats the personal lookup before linking or unlinking. A change to LINE enablement, channel, encrypted secret, linked owner, saved menu or the selected LIFF switch or IDs can stop creation with 409 `line_changed`. Browser menus ignore LIFF edits. Public URL path prefixes are preserved. Even an empty query or fragment is refused.
- The server records the installed menu in `richMenuId` and uses the nullable `unfinishedMenuId` for the new menu before upload or the old one awaiting deletion after replacement. After validation, Create removes any unfinished menu before creating another.
- The view, menu results and both CLI status commands show `unfinishedMenuId`. If cleanup after a failed creation also fails, the original error includes `details.unfinishedMenuId`. Check reports `exists` and `linked` for the saved menu only. **DELETE and CLI remove delete both recorded menus**, including a still-active saved menu. No other menus are listed or deleted.
- LINE failures use the same 502, 429 and 504 responses as the channel check. An incomplete full menu gives 502 `malformed`. Empty 200 bodies and JSON objects are accepted for validation, upload, link, unlink and deletion. If a creation reply is lost, `details.creationUncertain` is true. Check `name` and `createdAt` in the LINE console before retrying because a second menu could be created.
- If the link reply is lost, the server reads the personal menu once, saves the new menu only if LINE shows it as linked, and otherwise tries to remove it. It never relinks another menu, so a failed creation can leave you without a linked menu until the next Create (`check` shows `linked: false`).
- **Remove the menu before changing channels or disconnecting LINE.** These local changes forget the menu and leave it at LINE. Native backups preserve all five fields on restore to the same installation with a readable secret. A local disconnect on restore clears them without contacting LINE.
- Use `mynetwork line rich-menu status` to check with LINE, `mynetwork line rich-menu create [--target browser] [--replace]` (or `--target liff`) and `mynetwork line rich-menu remove`. Each accepts `--json` and `--data-dir`. Tested only with the local emulator.

### LINE photo delivery

With both `enabled` and `webhook.enabled` on and a readable channel secret, POST the raw UTF-8 JSON
`{destination, events}` with `x-line-signature` set to base64 of HMAC-SHA256 over those bytes using the channel secret.
Otherwise the root webhook (including requests with the prefix stripped) behaves like an unknown API path. Enabled webhook responses have empty bodies. The server returns 413 over 128 KiB, 401
for a missing or invalid signature, 400 for invalid UTF-8, JSON, event structure or more than 100 events, and 503
when four deliveries (including pending replies) are in progress or the batch cannot be saved. A 200 acknowledges durable queuing or an ignored
delivery, including an empty verification batch or a destination different from the last checked bot.

- POST link-code needs a stored channel and secret (409 `not_configured`, reason `line_credentials`). It returns 200 `{code, expiresAt}` once. Send the eight characters directly to the account in active mode. The code is case-insensitive and accepts surrounding whitespace and one optional hyphen after the fourth character. The server keeps a keyed digest for ten minutes on that channel. Success, 20 distinct wrong texts, replacement, unlinking or restart void it. DELETE link returns 200 `{ok:true}`. Neither operation takes a body or changes the settings version.
- The server remembers up to 20 attempt event IDs per pending code and the most recent successful link event as keyed digests. A repeated event spends no further attempt and gets no second reply. A first delivery marked `isRedelivery` still counts. Code changes, attempts and batch outcomes take effect only on commit.
- GET webhook-status returns 200 with `since`, `lastSignedAt`, `counts` by outcome, `lastOutcome`, `linkCodeWaiting` and `linkCodeExpiresAt`. Times are ISO timestamps. Absent times and the initial last outcome are null. Counters, text event history and pending codes live only in this process. One delivery can add several outcomes.
- Request outcomes are `busy`, `oversize`, `unsigned`, `invalid`, `unavailable`, `verified` and `destination` (a different bot). Events can record `ignored`, `linked`, `prompt`, `file_too_large`, `full`, `queued`, `duplicate` or `capture_deleted`. A job can record `created`, `duplicate`, `capture_deleted`, `disabled` (receiver or binding changed) or `failed` (including an expired final lease). A failed reply records `reply_failed` without retrying the job.
- Only messages with `mode: active`, `source.type: user` and the linked `source.userId` can create cards. Other senders, groups, rooms, external images and non-message events get no answer. Images require `contentProvider.type: line` and any `imageSet` needs an ID. A file requires a string `fileName` and nonnegative integer `fileSize`. The server discards the name and refuses oversized declarations before download. For both inputs, the server checks the bytes for JPEG, PNG or WebP regardless of the reported media type and applies the usual upload and decoding limits. Each picture creates a separate draft without meeting details and follows the usual AI settings and budget.
- Capture keys use `line:` and SHA-256 over a fixed label, channel ID and message ID. A native backup keeps the keys and excludes the master key. After restore and relinking the same channel, even with a different master key, redelivery skips a saved card and gives the fixed “Already handled” reply for a permanently deleted card. Neither takes a queue slot or downloads the picture again.
- Up to 50 queued and running pictures share the queue. Further pictures get a best-effort request to try later. Jobs survive a restart and stay local on restore. Backups exclude jobs. The server checks both switches, the channel and linked sender before download, again in the card write transaction and before a receipt. A mismatch before insertion stops the job without a card, AI read or receipt.
- Fixed replies use the installation's export and calendar language (default `zh-TW`). For a set, only the last indexed job can send a receipt. It counts distinct saved cards at that time, including existing duplicates. A complete set gets the full count. A partial set gets the saved count out of the total and a request to check My Network. Zero saved or no identifiable last member means no receipt. Built against a local emulator only. The real LINE service has not been exercised.

## Events

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/events` | read | Stream change notifications and job progress as named server-sent events with JSON data. |

**Requests**

- GET needs no parameters. Listen for `card`, `person`, `organization`, `tags`, `review`, `google`, `duplicateScan`, `job` and `system`. Fetch changed records separately.
- A heartbeat rechecks authorization every 25 seconds even when idle. Losing authorization closes the stream.

## MCP

| Method | Path | Access | What it does |
|---|---|---|---|
| POST | `/api/mcp` | read | Send a stateless MCP request. Tools that change data or call AI require write access. |
| GET | `/api/mcp` | read | Return 405 with `Allow: POST`. |
| DELETE | `/api/mcp` | write | Return 405 with `Allow: POST` after authorization. |

**Requests**

- POST JSON-RPC 2.0 with `Content-Type: application/json` and `Accept: application/json, text/event-stream`. Invalid headers give 415 and 406 respectively. Keep bodies within both the server upload limit and the 4 MiB transport limit. Send up to 100 messages per batch.
- For `tools/call`, send `id` and `params` with `name` and `arguments`. If `result.isError` is `true`, check `result.content[0].text`. Application errors use JSON. Unknown tools and invalid arguments can produce plain text. Notifications alone get 202 without a body.
- Authorized GET and DELETE return 405 with JSON-RPC error `-32000` and `Allow: POST`.

## Health

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/health` | public | Get server status, app version and storage backend. |

**Requests**

- GET needs no parameters. Read `status` (`ok`), `version` and `backend` (`local` or `supabase`).
