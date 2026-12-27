# Measure face recognition locally

Run from the repository root with Node 24, the project dependencies and both face models installed
in `./models` (or set `MYNETWORK_MODEL_DIR`). Evaluation reads local photos only. It never downloads
models or photos, opens the contacts database or changes your settings.

## Evaluate

```sh
npm run --silent face-eval -- test/fixtures/faces/manifest.json test/fixtures/faces --json /tmp/face-scores.json
```

The two arguments are the manifest and the image folder. Omit `--json <file>` for Markdown alone.
The equivalent command is `node tools/face-eval/main.ts <manifest.json> <image-folder> [--json <file>]`.
Progress goes to stderr. With npm, `--silent` keeps the script banner out of the Markdown on stdout.

The tool checks that every listed file exists. For each single-person photo it runs the product
detector with its usual defaults and embeds the largest face by box area. Check that this is the
person you labelled. The report lists group photos, unreadable images and photos without a usable
face separately. Invalid manifests, missing files and runs with fewer than two usable photos fail.

Each unordered pair counts once. A same-person score below the threshold is a miss. A
different-person score at or above it is a false match. The report shows product defaults,
the full calibration table and the contact calibration rule's suggestion, plus up to three
pairs at each extreme. The evaluator uses all pairs even when contact calibration would sample.
JSON adds every pair's file names, label comparison and cosine score. The number of pairs grows
quadratically with the number of usable photos. Keep reports private if file names identify people.

## Manifest

Use a nonempty JSON array with one object per image. See the [fixture manifest](../../test/fixtures/faces/manifest.json).
Unknown fields are rejected.

| Field | Meaning |
| --- | --- |
| `file` | Unique plain file name in the image folder, without path separators or `..`. |
| `person` | Stable ID shared by all portraits of the same person. This determines which pairs are positive. |
| `personName` | Display name. Both name and ID can be `null` for entries with a face count other than one. |
| `expectedFaces` | Optional nonnegative integer, default 1. Only 1 enters the measurement. |
| `sourceUrl` | URL of the page documenting the photo. |
| `license`, `author`, `year` | Licence or public-domain basis, creator and photo year. The year can be text for approximate dates or a positive integer. |
| `died`, `notes` | Optional year of death (same format as `year`) and free-text notes. |
| `downloadUrl`, `sha256` | Optional for evaluation. Downloading requires a direct HTTPS URL and the expected SHA-256 of the original bytes as 64 hexadecimal digits. |

## Download a pinned set

**Never commit downloaded photos.** Choose a folder outside the repository. There is no default
folder. The fixture manifest has no download URLs or hashes and cannot be downloaded.

```sh
npm run face-eval:download -- "$manifest" "$HOME/face-eval-photos"
npm run --silent face-eval -- "$manifest" "$HOME/face-eval-photos"
```

Set `manifest` to your JSON path first. The download command is also available as
`node tools/face-eval/download.ts <manifest.json> <folder>`. It checks all file names before
writing and processes every entry in order. It accepts only HTTPS on `upload.wikimedia.org`,
follows redirects within that origin, waits half a second between requests and allows 30 seconds
per request and 30 MB per file.

Each download goes to a temporary file. Only verified bytes appear at the final name.
The folder must support hard links so a concurrent writer's file is safe. Matching files are
skipped. A hash mismatch leaves any existing file untouched and removes the temporary download.
Check the reported failures before retrying. Any failed entry makes the command exit unsuccessfully.

## The modern set

[`modern.json`](modern.json) lists 46 colour photos of 19 people, pinned by download URL and SHA-256. The
README quotes its results. Every photo is a public-domain work of the US federal government on Wikimedia
Commons, taken from 1971 to 2021 where a date is known, of a person who has died. Each person's photos come
from different sessions. Per-photo source pages, licence tags, authors and years are in the manifest.

```sh
npm run face-eval:download -- tools/face-eval/modern.json "$HOME/face-eval-modern"
npm run --silent face-eval -- tools/face-eval/modern.json "$HOME/face-eval-modern"
```

Wikimedia limits downloads. If some entries fail with HTTP 429, wait about ten minutes and run the same
download again; verified files are skipped.

How the set was chosen:

- Colour photos from 1970 or later, at least about 150 px across the face, turned no more than about 45°.
  No paintings, scans of printed pages, enhanced copies, funerals, memorials or disaster sites.
- Only photos whose public-domain basis names a federal author or office. Seven candidates with an unnamed
  author, a third-party source or a photographer whose federal employment is unconfirmed were left out.
  Two people have a single photo left; they take part in different-person pairs only.
- Five photos in which another person's face is larger than the labelled person's were removed, because the
  evaluator measures the largest face. Check the largest face whenever you add a photo with other people in it.
