# HTTP API reference

[繁體中文](api.zh-TW.md)

Append each path to your server’s base URL (default `http://127.0.0.1:8787`). Replace parameters such as `:id`
with their values. Send `Authorization: Bearer <token>` for token access. A bearer token takes precedence over a
session cookie. Browser sessions require same-origin requests for changes, including sign-out, and for protected POSTs.

Use the lowercase UUIDv7 values returned by the API for record IDs. Lookups treat any other value as a
missing record. Fields that can supply new IDs, saved selections, import decisions and ID cursors reject
malformed IDs with 400. Browser session IDs use 64 lowercase hexadecimal characters.

GET and HEAD requests for backups, exports (including individual vCards and calendar feeds), print files, card
images and other blobs, card details and candidates, dashboard, storage and events return 403 `cross_site` when
`Sec-Fetch-Site` is `cross-site` or `same-site`. The guard allows `same-origin`, `none` and an absent header.

- **public** requires no prior sign-in. Keep the calendar URL private. Its secret filename grants access to the feed.
- **owner** requires the signed-in owner’s browser session. The server refuses both token scopes.
- **read** accepts a read token, a write token or the owner’s session.
- **write** accepts a write token or the owner’s session.

Application errors use JSON, for example
`{"error":{"code":"unauthorized","message":"Sign in to continue","details":{"reason":"login_required"}}}`.
`details` is optional. A 403 can indicate `read_only_token`, `session_required` or `cross_site`.

- 400 `bad_request`, 401 `unauthorized`, 403 `forbidden`, 404 `not_found`, 409 `conflict` or `not_configured`
- 413 `payload_too_large`, 415 `unsupported_media`, 429 `rate_limited` or `quota_exceeded`
- 500 `internal`, 502 `upstream_failed`, 503 `busy`, 504 `upstream_timeout`

A Google Contacts operation can return 503 `busy` with `details.reason` set to `google_busy`. Try again when the send finishes. If retries run out, Google status includes `last.reason` and `last.message`.
Google conflict questions show only differing entries and subfields in `mine` and `google`. The `mine` side reflects the proposed write.

See [request and response schemas](../src/shared/api.ts) and [error codes](../src/shared/errors.ts).
`GET /api/events` streams server-sent events (SSE). Fetch changed records separately.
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

## People

For contact and organization edits, send the `updatedAt` you loaded as `baseUpdatedAt`. A change to a
shared tag or organization can also change the contact’s version. On 409 `conflict`, keep the draft
and compare it with a fresh GET before saving again.

Contact, organization and role merges return `keptId`, `mergedId` and a unique `mergeId`. Use the
absorbed record’s `mergedId` in the unmerge path and send the original `mergeId` in the JSON body.
A different merge returns 409 `conflict`, even for the same pair. A GET by an absorbed contact or
organization ID includes `mergeId` on the returned detail. A duplicate review that merges the pair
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
| DELETE | `/api/people/:id` | owner | Delete a contact and keep their cards as drafts unless `deleteCards` is true. |
| POST | `/api/people/:id/identities/:roleId/merge` | write | Merge another role of this contact into `:roleId`. |
| POST | `/api/people/:id/identities/:roleId/unmerge` | write | Undo a role merge using the absorbed role’s ID. |
| POST | `/api/people/:id/merge` | write | Merge the contact named by `mergedId` into this one. |
| POST | `/api/people/:id/unmerge` | write | Undo a merge using the absorbed contact’s ID. |
| POST | `/api/people/duplicates/scan` | write | Start a background scan for possible duplicates. |
| GET | `/api/people/duplicates/scan` | read | Get the latest scan or select one with the `id` query parameter. |
| POST | `/api/people/duplicates/scan/:id/cancel` | write | Cancel a duplicate scan. |
| POST | `/api/people/:id/tag-suggestions` | write | Ask AI to suggest tags for one contact. |

## Cards

| Method | Path | Access | What it does |
|---|---|---|---|
| POST | `/api/cards` | write | Upload `front` and optional `back`, `portrait` and `relationship` as multipart form data. |
| GET | `/api/cards` | read | Page through cards by status or contact. |
| GET | `/api/cards/:id` | read | Get images, draft, extraction, codes, photos and possible matches. |
| PUT | `/api/cards/:id/draft` | write | Save the working draft. |
| DELETE | `/api/cards/:id/draft` | owner | Reset edits to the AI reading, QR data or a blank draft. |
| PUT | `/api/cards/:id/relationship` | write | Save when and how you received the card. |
| PUT | `/api/cards/:id/sides/:side` | owner | Add or replace a front or back image using the multipart `image` field. |
| DELETE | `/api/cards/:id/sides/back` | owner | Remove the back image. |
| POST | `/api/cards/:id/sides/:side/adjust` | write | Adjust the crop and rotation of one side. |
| POST | `/api/cards/:id/reprocess` | write | Queue another processing pass. Only the owner’s session may set `replaceDraft: true` to discard edits. Write tokens must omit it or set it to `false`. |
| POST | `/api/cards/read-waiting` | write | Queue skipped readings and optionally retry failed ones. |
| GET | `/api/cards/:id/candidates` | read | List possible cardholders and the evidence for each match. |
| POST | `/api/cards/:id/preview` | read | Preview how confirmation would change a contact. |
| POST | `/api/cards/:id/confirm` | write | Confirm the card and link it to a new or existing contact. |
| POST | `/api/cards/:id/detach` | write | Return a card to drafts. `removeAdded` can also remove a contact created solely from it. |
| POST | `/api/cards/:id/archive` | write | Archive a card. |
| POST | `/api/cards/:id/restore` | write | Restore an archived card. |
| DELETE | `/api/cards/:id` | owner | Permanently delete a card. |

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

## Tags

For `PUT /api/tags/:id`, send the new `name` and `category` with the original pair from `GET /api/tags`,
for example `{"name":"Optics","category":"industry","base":{"name":"Lens","category":"custom"}}`.
Both original values must match exactly. A mismatch returns 409 `conflict` without writing anything.
`error.details.reason` is `tag_changed` and `error.details.stored` contains the current `id`, `name` and
`category`. Compare them with the draft before retrying with the returned name and category as `base`.
Omitting `base` returns 400 `bad_request`. Explicit `base: null` skips the check, like an organization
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

## Review

Only the owner’s session can list or answer `google_conflict`, `google_deleted` and `google_merged` questions.
Both token scopes omit them before paging, including when filtering by Google kind or browsing resolved questions.
Tokens receive no Google resource names or Google-side values. Review and dashboard counts, including MCP counts,
still include Google questions.

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/review` | read | List review questions with context, filtered by status or kind. |
| POST | `/api/review/:id/answer` | write | Answer a review question. Only the owner can answer Google questions. |

For a `duplicate_person` question with `scope: "pair"`, send both IDs from `payload.personIds` in `personIds` (either order) with `merge`, `different` or `dismiss`.
The server follows merges before checking both IDs, including for questions from older backups. If the pair has changed, it returns 409 `conflict` and changes nothing. Reload `GET /api/review` to see the current pair.
Omitting `personIds` applies the answer to the question’s current pair.

For `google_update`, send the question’s `etag`, `hash` and a `decision` of `take_google`, `keep_mine` or `later`. A `google_conflict` also accepts `take_google`.

For `action: "google_deleted"`, send `decision` (`stop` or `recreate`) and the card’s `resourceName`.
If the card contains `mergedWith`, include both its `personId` and `resourceName` in that object.
Otherwise omit `mergedWith`. A mismatch returns 409 and requires a fresh review.

## Search

| Method | Path | Access | What it does |
|---|---|---|---|
| POST | `/api/search/ask` | write | Use AI to turn a question into filters and return matching contacts. |

## Dashboard

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/dashboard` | read | Get counts, reminders, recent contacts, drafts and review totals. |

## Import

| Method | Path | Access | What it does |
|---|---|---|---|
| POST | `/api/import/preview` | write | Upload a vCard or CSV `file` as multipart data to preview contacts, matches and `fileSha256`. |
| POST | `/api/import/apply` | write | Resubmit the file with `fileSha256` and JSON `decisions` to create, skip or merge contacts. |

## Export

An `ids` list exports those people in the order listed. Of the other filters, only `status` and `self` still apply.
IDs that match no contact you can export (unknown, deleted, merged into another contact, malformed, or excluded by
`status` or `self`) are left out without an error, so the file can hold fewer people than you listed. An empty
result is an empty file, never everyone.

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

## Print

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/print/scan-sheet.pdf` | read | Lay out scanned cards on A4 or Letter PDF sheets. |
| GET | `/api/people/:id/identities/:identityId/card.svg` | read | Render a role’s business card as SVG. |
| GET | `/api/people/:id/identities/:identityId/card.png` | read | Render a role’s business card as PNG at the requested resolution. |
| GET | `/api/people/:id/identities/:identityId/card-sheet.pdf` | read | Lay out copies of one role’s card on a printable PDF sheet. |
| GET | `/api/self/cards` | read | List the owner’s roles and their SVG, PNG and vCard links. |

## Backup

Inspection and restore return 400 `bad_request` when the [expansion limits](../README.en.md#where-your-data-lives)
are exceeded. The reason is `backup_expanded_size` (with `maxBytes`) or `backup_compression_ratio` (with `maxRatio`).

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/backup` | owner | Download a ZIP backup with pictures by default. Use `photos=0` to omit them. |
| POST | `/api/backup/inspect` | owner | Verify a ZIP on an empty installation and return its manifest, `uploadId` and expiry. |
| POST | `/api/backup/restore` | owner | Restore a ZIP or an inspected `uploadId` into an empty installation. |

## Google

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/google/status` | read | Check the account, selection, last send and receive (`lastReceive`), conflicts and `stopped` count. A pending `importPreview` for the connected account has `count` and `at`. Owner sessions also receive `stoppedContacts`. |
| POST | `/api/google/start` | owner | Start Google OAuth with new or saved client credentials. |
| GET | `/api/google/authorize` | owner | Redirect the current session to Google for consent. |
| GET | `/api/google/callback` | owner | Complete Google authorization and redirect to settings. A running send redirects the browser with `authorization=busy`. |
| POST | `/api/google/start-over` | owner | Clear local links and pending creates to start over with the confirmed account. |
| POST | `/api/google/disconnect` | owner | Disconnect the Google account and remove its local refresh token. |
| PUT | `/api/google/options` | owner | Set contact selection and daily sending. Include the [original options](#settings) in `base`. |
| POST | `/api/google/import/preview` | owner | Queue a full read of unlinked contacts. Returns a job `id` (202). |
| GET | `/api/google/import/preview` | owner | Read the current `previewId` and file-import style `contacts` with active duplicate candidates and organization matches. |
| POST | `/api/google/import/apply` | owner | Queue `{previewId, decisions}` using file import decisions. Omitted positions are skipped. Returns a job `id` (202). |
| GET | `/api/google/import/jobs/:id` | owner | Read import job `status` and the completed apply `report`. Its `notices` identify changed and already linked rows by position. `person_stopped` means the merge preserved a stopped link. |
| POST | `/api/google/receive` | owner | Queue a receive for linked contacts. Changes wait in Review. |
| POST | `/api/google/send` | owner | Queue a send to Google Contacts. |
| POST | `/api/google/send-again` | owner | Resume sending for `personId` and `resourceName`. The `outcome` is `resume` for an existing Google contact or `create` for a new one next send. Use `preview: true` to check without changing the link, then pass the outcome as `expected` to reject changes with 409. |
| POST | `/api/google/cancel` | owner | Request cancellation of a send, receive or import. |

## Settings

Send all new field values at the top level alongside `base`, which holds the original values shown to the owner.
Copy the fields below from `GET /api/settings`, or `GET /api/google/status` for Google options.

- For `PUT /api/settings/preferences`, copy `preferences` (`language` and `defaultRegion`) into `base`. A conflict reports `preferences_changed`.
- For `PUT /api/settings/ai`, copy only `provider`, `model` and `baseUrl` from `ai` into `base`. A conflict reports `ai_changed`.
- For `PUT /api/settings/face`, copy `face` (`suggestThreshold` and `strongThreshold`) into `base`, including when applying a suggestion. A conflict reports `face_changed`.
- For `PUT /api/google/options`, copy `options` into `base`. Include `tagIds` (`null` for everyone or a nonempty list) and `daily`. A conflict reports `google_options_changed`.

A missing, incomplete or invalid `base` returns 400 `bad_request`. Explicit `"base": null` skips the comparison.
If any original value has changed, the server saves nothing and returns 409 `conflict`. Check `error.details.reason` and review
`error.details.stored`, which contains the current fields in the same shape as `base`. For a retry, use
`stored` as the new `base` and copy its values for untouched fields.

For AI, send `apiKey` only at the top level. A string replaces the key, an empty string removes it and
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

Each monthly limit accepts a nonnegative integer or `null` for unlimited use. Zero pauses billed
calls. `warningPercent` is an integer from 1 to 100. A missing or incomplete `base` returns 400
`bad_request`. Scripts can send `"base": null` to replace all three values unconditionally.

Success returns the three saved values. If any original value differs, the server writes nothing
and returns 409 `conflict` with `error.details.reason` set to `limits_changed` and all three current
values in `error.details.stored`. Review the changes before retrying. Use `stored` as the new `base`
and copy its values for any fields you did not edit.

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/settings` | read | Get preferences, AI configuration, model choices and face recognition settings and status. |
| GET | `/api/settings/storage` | read | Check database and file locations, usage, free space and the upload limit. |
| PUT | `/api/settings/preferences` | owner | Set the export and calendar language and default phone region. |
| GET | `/api/settings/ai/usage` | read | Get monthly usage by purpose and model, limits and recent totals. |
| PUT | `/api/settings/ai/limits` | owner | Set monthly call and token limits and the warning threshold. |
| PUT | `/api/settings/ai` | owner | Save the AI provider, model, server URL and key settings. |
| POST | `/api/settings/ai/models` | owner | Ask the AI provider for available model IDs. |
| POST | `/api/settings/ai/check` | owner | Test the AI connection and report latency. |
| PUT | `/api/settings/face` | owner | Set the similarity thresholds for suggestions and review questions. |
| GET | `/api/settings/face-models` | read | Get model status, download progress and counts of confirmed faces. |
| GET | `/api/settings/face-models/unmatched` | owner | List confirmed faces missing after a rescan and their crop references. |
| POST | `/api/settings/face-models/install` | owner | Start installing face models or join an ongoing download. |
| POST | `/api/settings/face-models/calibration` | owner | Queue a local measurement of matching thresholds on confirmed faces. |
| GET | `/api/settings/face-models/calibration/:id` | read | Get measurement progress and the report when ready. |
| DELETE | `/api/settings/face-models/calibration/:id` | owner | Cancel a measurement job. |

## Events

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/events` | read | Stream change notifications and job progress as named server-sent events with JSON data. |

## MCP

| Method | Path | Access | What it does |
|---|---|---|---|
| POST | `/api/mcp` | read | Send a stateless MCP request. Tools that change data or call AI require write access. |
| GET | `/api/mcp` | read | Return 405 with `Allow: POST`. |
| DELETE | `/api/mcp` | write | Return 405 with `Allow: POST` after authorization. |

## Health

| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/api/health` | public | Get server status, app version and storage backend. |
