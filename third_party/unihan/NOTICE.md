# Unicode Unihan stroke counts

My Network groups names using the `kTotalStrokes` field of `Unihan_IRGSources.txt` from the
[Unicode 18.0.0 Unihan database](https://www.unicode.org/Public/18.0.0/ucd/Unihan.zip).
`tools/unihan.ts` extracts the counts and compresses them by code point into
`src/server/domain/strokes.ts`. The [Unicode License V3](LICENSE.txt) is copied unchanged.
