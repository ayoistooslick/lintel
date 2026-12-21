# Seasonal Christmas layer

The Christmas look is a temporary visual layer. It does not replace Lintel's
normal branding or icons outside the season.

## Schedule

`src/lib/seasonal.tsx` activates the layer from **21 December** up to, but not
including, **20 January**, using the Lagos (Africa/Lagos) calendar. The provider
re-checks the date every minute, so the normal logo and Lucide icons return
automatically when the window ends. There is no snow toggle.

The schedule is one date check in `isChristmasSeason()`. Change those two dates
to move or disable the season.

## Signature L with Santa hat

The original signature L is the vector path in `src/components/logoPaths.ts`
(traced from the supplied 1080 × 1080 mark). All normal logo variants remain
unchanged in `public/logo/`.

The Christmas artwork was made in two steps:

1. The original mark was exported to a high-resolution transparent PNG:
   `artwork/lintel-mark-original.png` (1536 × 2202).
2. A reference image of that mark on white (`artwork/lintel-mark-edit-source.png`)
   was edited with image generation to add a realistic red velvet Santa hat with
   white fur trim and a pom-pom. The generated edit is `artwork/generated-edit-1.png`.
3. The hat was extracted from the generated edit as a transparent PNG
   (`artwork/lintel-santa-hat.png`). It is composited onto the **exact vector L**
   rather than the generated mark, so the silhouette, proportions and geometry
   of the signature L cannot change.

Production files:

- `public/logo/lintel-santa-hat.png` — transparent hat asset used by the logo
  component.
- `public/logo/lintel-christmas-mark.svg` — clean SVG wrapper with the exact
  vector L and the transparent hat PNG embedded as a data URI, for light
  surfaces.
- `public/logo/lintel-christmas-mark-inverse.svg` — the same SVG wrapper with
  the white L, for dark surfaces.
- `public/logo/lintel-christmas-mark.png` — final transparent PNG with the ink
  L and hat, for light surfaces.
- `public/logo/lintel-christmas-mark-inverse.png` — the same transparent PNG
  with the white L, for dark surfaces.

`src/components/Logo.tsx` draws the exact L with `fill="currentColor"` and
overlays `lintel-santa-hat.png` at fixed symbol coordinates when the season is
active. The SVG uses `overflow: visible` so the hat can rise above the L box
without changing layout dimensions.

## Christmas icon pack

The seasonal icons come from the **With Icons Christmas style** (`@withicons/holiday`
0.6.0), which is MIT licensed and draws 1,000 icons on a consistent 24 × 24
grid. The licence is in `src/components/icons/christmas/LICENSE` and
`THIRD_PARTY_NOTICES.md`.

Only the icons Lintel uses are vendored into `src/components/icons/christmas/iconNodes.ts`
— 78 icons covering all 77 Lucide icons used by the app plus the snowflake and
Christmas tree decorations. No icon is fetched from a CDN.

`src/components/icons.tsx` exports every icon under the same name as the
existing Lucide import. Each wrapper reads `useSeasonalTheme()`:

- In season: renders the bundled With Icons Christmas icon with
  `data-seasonal-icon="<Name>"`.
- Outside the season: renders the original Lucide icon.

The mapping covers navigation, buttons, empty states, feature cards, dashboard
cards, toasts, status icons and decorations. Icons that are already
season-specific (`Snowflake`, `ChristmasTree`) are rendered directly through
`ChristmasIcon`.

The CSS variables in `src/index.css` recolour the pack to Lintel's palette:
ink/charcoal outlines (`currentColor`), white snow, signal green (`#b8f36b`)
and deep green accents. Snowfall flakes use `currentColor` for the whole glyph
so the existing light-theme visibility fix still applies.

## Preserved behaviour

- Global snowfall and garland stay in `src/components/SeasonalDecor.tsx`.
- Reduced-motion rules in `src/index.css` hide snowfall and stop garland and
  tree motion.
- The landing page signed-in CTA remains "Go back in" → `/dashboard`.
- The normal Lintel logo, wordmark and icon set return automatically outside
  the seasonal window.
