# Pult's brand assets

The sources, as Anton supplied them:

- `icon.svg`: the app icon, on a 1024 artboard with the macOS margin.
- `small-icon.png`: the icon for small sizes (32 px and below). It has no vector source.
- `logo.svg`: both wordmarks. `logo-white.svg` and `logo-color.svg` are cut from it, each with a tight viewBox.

Traced by hand, not supplied: `mark.svg`, the P of `small-icon.png` in one colour (its depth at half opacity) for icons the workbench masks with a theme colour, as the left panel's Threads tab.

Drawn for Pult.app's installer: `dmg-background.svg`, its window's background, from `logo-color.svg`'s wordmark, colours and staff. Its text is in macOS's Helvetica, and the artifact script renders it at both scales with `sips` (`desktop/src/brand.ts`, `dmgBackground`).

`vp run icons:export` renders every desktop and web icon from them into `prod/` and `dev/`, and the dev web icons into `apps/pult/public`. `vp run icons:check` fails if a written icon differs from a fresh render. Do not edit the rendered files. Pult.app's brand (`desktop/src/brand.ts`, `icons`) takes its packaged icons from `prod/` and a development run's dock icon from `dev/`. Dev is black and white: its icon is `icon.svg` with the four coloured fills set to white, and its small P is solid black.

Upstream's `assets/dev`, `assets/prod` and their Icon Composer projects stay as upstream ships them, and nothing of Pult's reads them.
