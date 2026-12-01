# Pult's brand assets

The sources, as Anton supplied them:

- `icon.svg`: the app icon, on a 1024 artboard with the macOS margin.
- `small-icon.png`: the icon for small sizes (32 px and below). It has no vector source.
- `logo.svg`: both wordmarks. `logo-white.svg` and `logo-color.svg` are cut from it, each with a tight viewBox.

Traced by hand, not supplied: `mark.svg`, the P of `small-icon.png` in one colour (its depth at half opacity) for icons the workbench masks with a theme colour, as the left panel's Threads tab.

Drawn for Pult.app's installer: `dmg-background.svg`, its window's background, from `logo-color.svg`'s wordmark, colours and staff. Its text is in macOS's Helvetica, and the artifact script renders it at both scales with `sips` (`desktop/src/brand.ts`, `dmgBackground`).

`prod/` and `dev/` hold the icons rendered from `icon.svg`, and from `small-icon.png` at 32 px and below. Dev is black and white: its icon is `icon.svg` with the four coloured fills set to white, and its small P is solid black. Their renderer isn't in this repository: it is `scripts/pult/render-icons.ts` in the prior line, `ashakirzianov/pult-app`, whose output these are, byte for byte (the root's `icons:*` scripts are upstream's, for T3's icons). To render, put the sources in its `assets/pult/`, run `vp run icons:export` there, and copy its `assets/pult/prod` and `assets/pult/dev` back here. Do not edit the rendered files. Pult.app's brand (`desktop/src/brand.ts`, `icons`) takes its packaged icons from `prod/` and a development run's dock icon from `dev/`.

The web client's icons are copies, at upstream's names: prod's are `t3-black-web-*` in the root's `assets/prod/`, dev's `blueprint-web-*` in `assets/dev/`, and dev's again in `apps/web/public/`. After a render, copy the 180, 16 and 32 px icons and the `.ico` to each, and scale the 192 and 512 px ones down from the same variant's `universal-1024.png`, from the repository's root (prod's 192 here):

```sh
sips -z 192 192 apps/pult/assets/pult/prod/universal-1024.png --out assets/prod/t3-black-web-icon-192x192.png
```
