# Usage statistics (for the maintainer)

After each run DirectionalBinDenoise posts one row of anonymous usage statistics to a Google
Form; the linked Google Sheet then has **one row per run and one column per parameter**, ready
to sort, filter and pivot. Nothing is written to the PixInsight console. If `TELEMETRY.url` is
empty, the script sends nothing and hides its checkbox.

## Where the data is

- Form: **DirectionalBinDenoise usage** (Google Drive of the maintainer's account), published
  with access "anyone with the link"; no e-mail collection, no sign-in.
- Sheet: **DirectionalBinDenoise usage (Ответы)**, locale *United States* so that `0.9` is
  stored as a number (a comma-decimal locale would turn it into text or even a date).

## Columns

| Column | Key | Example |
| --- | --- | --- |
| Event | `event` | `run` or `error` |
| Script version | `script` | `0.4.0` |
| PixInsight version | `pi` | `1.9.6-0` |
| OS | `os` | `Windows` |
| Installation ID | `install` | random, 16 hex digits, one per installation |
| Colour | `color` | `RGB` / `mono` |
| Megapixels | `megapixels` | `26.1` |
| Peak S/N | `peak_snr` | `12.2` (S/N of the brightest structure at 4 px, from Auto settings) |
| Signal coverage (%) | `coverage_pct` | `6.2` (share of the frame with signal, from Auto settings) |
| Protection (S/N) | `protection` | `14` |
| Levels | `levels` | `5` |
| Linear blur | `linear_blur` | `yes` / `no` |
| Blur length | `length` | `3` (only when the linear blur is on) |
| Direction smoothing (px) | `dir_smoothing` | `12` (only when on) |
| Blur amount | `blur_amount` | `1` (only when on) |
| Mask threshold | `mask_threshold` | `8` (only when on) |
| Amount | `amount` | `0.9` |
| Quality | `quality` | `Fast`, `Normal`, `Best (slow)` |
| Auto settings kept | `auto_kept` | `yes` when the run used the automatic values unchanged |
| Previews | `previews` | number of region previews computed before OK |
| In place | `in_place` | `yes` / `no` |
| Mask output | `mask_output` | `yes` / `no` |
| Run time (s) | `seconds` | `110.4` |
| Error | `error` | message of a failed run, file paths replaced by `<path>` |

Useful views: distinct installations = `COUNTUNIQUE` of *Installation ID*; share of
*Auto settings kept* = `yes` (are the automatic values good enough?); the settings people end
up with against *Peak S/N*; filter *Event* = `error` to see what fails.

## Adding a column

1. In the form add a **Short answer** question (duplicate an existing one to keep the type).
2. Open the public form and read the new question's id: in the browser console,
   `document.querySelectorAll('[data-params]')` — the number after `[[` is the entry id.
3. Add `key: "entry.<id>"` to `TELEMETRY.fields` and fill `r.key` in `telemetryRecord()`.
4. Add the key to `KEYS` in `tools/smoketest.js`, run both tests, release.

## What is never sent

Image data, image or file names, paths, FITS keywords, object names, coordinates or site
locations. The installation id is random and kept only in PixInsight's settings.

## Tests

`tools/smoketest.js` replaces the form address with a test one and uses a fake network, so the
tests never post to the real form.
