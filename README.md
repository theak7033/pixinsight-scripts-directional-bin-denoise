# pixinsight-scripts-directional-bin-denoise

**DirectionalBinDenoise** — a PixInsight script that denoises very noisy, starless images of
faint filamentary objects (supernova remnants, faint OIII shells) by recursive adaptive
binning, with the bins stretched along the local filament direction.

Status: **v0.4.0, not yet run inside PixInsight.** The math is plain JavaScript and was tested
in Node on a real 6252×4176 OIII stack and by `tools/selftest.js`. The dialog, the preview
panel and the image read/write calls follow the conventions of my other PixInsight 1.9.4 (V8)
scripts, but they have not been tried in PixInsight yet.

No neural network, no training, no outside data: every output pixel is a weighted average of
input pixels.

## How it works

Binning improves S/N, so a noisy area can be replaced by its bin average. Done directly that
looks patchy and blurs everything equally, so the script does it recursively and selectively:

1. **Levels.** Level 1 is the image itself. Each further level doubles the bin size
   (2, 4, 8, 16 px …).
2. **Protection.** Starting from the finest level, a pixel is kept at a level if its signal
   above the sky reaches the target S/N there. Whatever is still too noisy is passed on to
   the next, coarser level. The coarsest level takes everything that is left.
3. **Smooth blending.** The masks between levels are soft ramps, smoothed at the scale of
   their level, and the averages are sliding windows rather than fixed blocks, so there are
   no patches, only gradients.
4. **Linear blur.** At every level the averaging window is stretched along the local
   structure direction: its length is `linear blur × bin size`, its width about a third of
   the bin. A filament is averaged along itself, not across, so it is denoised without being
   widened. The direction map comes from the structure tensor of a first, plain-binning pass.
5. **Structure mask.** The linear-blur result is used only where there is directed structure
   (local contrast well above what noise alone would leave there, with a well-defined direction). Uniform areas get the
   plain square-bin result.

```
result = mask · (recursion with linear blur) + (1 − mask) · (recursion with plain bins)
```

## Preview

The right half of the dialog is a preview panel.

1. It opens on the **whole image**, stretched for display and not denoised.
2. **Drag a rectangle** with the mouse to zoom into that region (still the original). Drag
   again inside it to zoom further; a **double-click** (or the **Whole image** button) goes back.
   Hold the **right mouse button** to see the original for as long as it is held.
3. Change any setting and the region is denoised again by itself half a second after the last
   change (*Update automatically*). **Denoise region** does the same on request.

*Show* switches between the original, the denoised result and the structure mask without
recomputing. Selecting a PixInsight preview of the image in the view list zooms straight to it.

The automatic update is limited to regions of up to 3 megapixels, and never runs on the whole
image, because that takes as long as the final run. A region is processed with the noise and
sky models of the whole image and with a margin around it, so it shows what the full run will
produce there (the self-test checks this). **OK** always processes the whole image.

## Settings

When an image is selected, **Auto settings** measures its noise and how far the brightest
structure stands above it, and fills in mild starting values (it runs by itself on selection;
the button repeats it). These are a starting point from simple rules, not an optimum.

**Binning**

| Setting | Default | Meaning |
| --- | --- | --- |
| Protection (target S/N) | 14 | S/N a level must reach to be kept. Lower = more detail and more noise left; higher = smoother. |
| Recursion levels | 5 | Number of bin levels (5 = bins of 1, 2, 4, 8, 16 px). |

**Linear blur along filaments** (can be switched off entirely: plain binning only)

| Setting | Default | Meaning |
| --- | --- | --- |
| Length (× bin size) | 3 | Blur length along the filament as a multiple of each level's bin size, 0.5 – 12. Around 3 keeps detail most accurately; 6 and more gives silkier, more continuous filaments. |
| Direction smoothing (px) | 12 | How smoothly the direction map varies. Higher suits wide bundles of parallel filaments; about 4 × the length is a good start. |
| Amount | 1 | How much of the linear-blur result is used inside the structure mask. |
| Structure mask threshold | 8 | Local contrast, in units of what noise alone leaves, where the mask starts (full at twice that). Higher = only stronger filaments get the linear blur. |

**Output**

| Setting | Default | Meaning |
| --- | --- | --- |
| Overall amount | 1 (Auto: 0.9) | Blend of the result with the original image. |
| Quality | Normal | Coarse levels are computed on reduced grids for speed. *Normal* is nearly identical to *Best*. |

Options: create a new image (default) or replace the target, and output the structure mask to
see where the linear blur was applied.

## Usage statistics

After each run the script can send one **anonymous** record so its author can see how it is
used and what fails. It is **on by default**; untick *Send anonymous usage statistics* (next to
*OK*) to switch it off — the choice is remembered. It works silently, without console messages.

Sent: script and PixInsight version, operating system, a random installation id (made once,
kept only in PixInsight's settings), colour or mono, image size in megapixels, the measured
S/N of the brightest structure and the share of the frame with signal, the settings of the
dialog, whether the automatic settings were kept, the number of previews, run time, and the
error message if the run failed (with file paths removed).

Never sent: image data, image or file names, paths, FITS keywords, object names, coordinates
or site locations. Without a network nothing happens; the run is never affected.

## Input

- A **starless** image. Stars are treated as structure and will be smeared.
- Mono or RGB; each channel is processed separately.
- Linear or stretched. The noise level is measured locally from the image itself.

## Install

Needs PixInsight 1.9.4 or later.

### A. By URL, from the update repository (easiest — no download)

1. In PixInsight: **Resources → Updates → Manage Repositories**, click **Add**, and enter
   ```
   https://raw.githubusercontent.com/theak7033/pixinsight-scripts-directional-bin-denoise/main/repository/
   ```
   then **OK**.
2. **Resources → Updates → Check for Updates**. *DirectionalBinDenoise* is listed; keep it
   ticked and click **Apply**.
3. Let PixInsight restart. The script is under **Script → Utilities → DirectionalBinDenoise**.

New versions arrive the same way, through **Check for Updates**.

The repository's manifest carries a placeholder signature, as many community repositories
do; current PixInsight builds install it anyway. If yours refuses it, use way B.

### B. From the file

Copy `src/scripts/DirectionalBinDenoise/DirectionalBinDenoise.js` (a single file) anywhere,
then in PixInsight:

- *Script > Execute Script File…* and choose `DirectionalBinDenoise.js`, or
- *Script > Feature Scripts… > Add* the folder; the script then appears as
  *Script > Utilities > DirectionalBinDenoise*.

## Test

```
tools/test.sh
```

Runs the math block of the script on a synthetic image and checks that the settings behave as
described and that a preview region equals the same region of a full run. The smoke test runs the dialog flow and
the usage statistics against fakes of the PixInsight API (it never posts to the real form).
Neither replaces a run inside PixInsight.

On a real test (a 1536×1536 cut of an OIII stack with synthetic noise added to a clean
reference) the default settings reduced the error to about 0.19 of the noise sigma, against
0.23 for a plain Gaussian blur. A full 6252×4176 frame took about 110 s in Node at *Normal*
quality.

## Limits

- The structure mask can pick up the uneven borders of a stacked frame; crop them first.
- The linear blur follows whatever direction the first pass sees. With a long length (6 and
  more) it can impose a combed look on diffuse areas between filaments.
- It is a denoiser for pretty pictures, not for photometry: the windows adapt to the signal.

## Release

```
tools/build-package.sh <version>
```

Runs the tests, zips `src/scripts` into `repository/` and writes the package name, sha1 and
date into `repository/updates.xri`. Commit `repository/` and push to `main`: that is what the
install URL serves.

## License

MIT — see [LICENSE](LICENSE).
