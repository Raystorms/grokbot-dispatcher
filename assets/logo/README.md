# Logo and icon assets

## Files

| File | Use |
|------|-----|
| `logo.svg` | Full square logo (ring + orb + nodes) |
| `logo-wordmark.svg` | Wordmark for light backgrounds (README, docs) |
| `logo-wordmark-dark.svg` | Wordmark for dark backgrounds |
| `logo-512.png`, `logo-256.png` | Raster logo at 512 and 256 px |
| `mark.svg` | Circle mark for standard sizes (32 px and up) |
| `mark-small.svg` | Circle mark optimised for 16 and 24 px (wider strokes) |
| `mark-template.svg` | macOS menu-bar template source (black + alpha mask) |
| `mark-16.png`, `mark-24.png` | Small mark, pixel-hinted by `src/hint.py` |
| `mark-32.png`, `mark-48.png`, `mark-256.png` | Mark at standard icon sizes |
| `mark-template.png` | macOS menu-bar template image at 18 px |
| `mark-template@2x.png` | macOS menu-bar template image at 36 px (Retina) |
| `icon.ico` | Windows tray icon (16, 24, 32, 48, 256 px, embedded) |
| `social.png` | Open Graph / social preview card (not shipped in the npm package) |

## Rebuilding

Two scripts live in `src/`. Run them from any directory — they always write output to `assets/logo/`.

**Regenerate all SVGs** (requires only Python's stdlib):

```sh
python3 src/gen.py
```

**Regenerate pixel-hinted PNGs and the template images** (requires `Pillow`, `numpy`, and `rsvg-convert`):

```sh
python3 src/hint.py
```

`mark-small.svg` is the source for the 16 px and 24 px mark PNGs and for `icon.ico`. Re-exporting `mark-small.svg` alone is not enough to reproduce `mark-16.png`, `mark-24.png`, or `icon.ico` — those need the pixel-hinting pass in `hint.py`.

The Windows `icon.ico` bundles all five sizes (16/24/32/48/256 px) and must be rebuilt with an ICO-aware tool such as `icotool` or Inkscape after updating the relevant PNGs.
