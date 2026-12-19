# pixinsight-scripts-directional-bin-denoise

**DirectionalBinDenoise** — a PixInsight script that denoises very noisy, starless images of
faint filamentary objects (supernova remnants, faint OIII shells) by recursive adaptive
binning, with the bins stretched along the local filament direction.

Status: **v0.1.0, not yet run inside PixInsight.** The engine (all of the math) is plain
JavaScript and was tested in Node on a real 6252×4176 OIII stack and by `tools/selftest.js`.
The dialog and the image read/write calls follow the same pattern as my other scripts but
have not been tried in PixInsight yet.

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
   (local contrast well above the sky's, with a well-defined direction). Uniform areas get the
   plain square-bin result.

```
result = mask · (recursion with linear blur) + (1 − mask) · (recursion with plain bins)
```

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| Protection (target S/N) | 14 | S/N a level must reach to be kept. Lower = more detail and more noise left; higher = smoother. |
| Recursion levels | 5 | Number of bin levels (5 = bins of 1, 2, 4, 8, 16 px). |
| Linear blur preset | – | *Standard* (3, 12), *Long (silky)* (6, 24) or *Plain binning only*. |
| Linear blur (× bin size) | 3 | Blur length along the filament as a multiple of each level's bin size. 0 = off. |
| Direction smoothing (px) | 12 | How smoothly the direction map varies. Higher suits wide bundles of parallel filaments. |
| Linear blur amount | 1 | How much of the linear-blur result is used inside the structure mask. |
| Structure mask threshold | 4 | Local contrast, in units of the sky's, where the mask starts (full at twice that). Higher = only stronger filaments. |
| Overall amount | 1 | Blend of the result with the original image. |
| Quality | Normal | Coarse levels are computed on reduced grids for speed. *Normal* is nearly identical to *Best*. |

Options: create a new image (default) or replace the target, and output the structure mask to
see where the linear blur was applied.

## Input

- A **starless** image. Stars are treated as structure and will be smeared.
- Mono or RGB; each channel is processed separately.
- Linear or stretched. The noise level is measured locally from the image itself.

## Install

Copy the folder `src/scripts/DirectionalBinDenoise` (both files) anywhere, then in PixInsight:

- *Script > Execute Script File…* and choose `DirectionalBinDenoise.js`, or
- *Script > Feature Scripts… > Add* the folder; the script then appears as
  *Script > Utilities > DirectionalBinDenoise*.

## Test

```
node tools/selftest.js
```

Runs the engine on a synthetic image and checks that the settings behave as described.

On a real test (a 1536×1536 cut of an OIII stack with synthetic noise added to a clean
reference) the default settings reduced the error to about 0.19 of the noise sigma, against
0.23 for a plain Gaussian blur. A full 6252×4176 frame took about 110 s in Node at *Normal*
quality.

## Limits

- The structure mask can pick up the uneven borders of a stacked frame; crop them first.
- The linear blur follows whatever direction the first pass sees. With *Long* settings it can
  impose a combed look on diffuse areas between filaments.
- It is a denoiser for pretty pictures, not for photometry: the windows adapt to the signal.

## License

MIT — see [LICENSE](LICENSE).
