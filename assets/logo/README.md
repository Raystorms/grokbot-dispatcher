# Logo and icon assets

## Files

| File | Use |
|------|-----|
| `logo.svg` | Full square logo (ring + orb + links + nodes) |
| `logo-wordmark.svg` | Wordmark for light backgrounds (README, docs) |
| `logo-wordmark-dark.svg` | Wordmark for dark backgrounds |
| `logo-512.png`, `logo-256.png` | Raster logo at 512 and 256 px |
| `tray-template.png`, `tray-template@2x.png` | macOS menu-bar template image (black + alpha, so it follows the light or dark menu bar), 24 x 18 pt at 1x and 2x |
| `tray.ico` | Windows notification-area icon (16, 20, 24, 32, 40, 48, 64 px; 32-bit BMP entries) |
| `tray-error.ico` | The same with amber links and nodes, shown while the watcher's polls fail |
| `social.png` | Open Graph / social preview card (not shipped in the npm package) |

The tray icons are the logo's own shapes, not the orb alone: the orb with its eyes, and the three links fanning out to their nodes (the dispatching), so the icon isn't mistaken for a Grok Bot's.

## Rebuilding

The scripts live in `src/`. Run them from any directory — they always write output to `assets/logo/`.

**Regenerate the SVGs** (requires only Python's stdlib):

```sh
python3 src/gen.py
```

**Regenerate the tray icons** (requires only Node):

```sh
node src/tray.mjs [--preview <dir>]
```

It draws the shapes itself (sampled 16 x 16 per pixel) and encodes the PNG and ICO files, so no image tool is needed. `--preview <dir>` also writes every Windows size as a PNG there, to look at.
