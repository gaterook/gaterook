# GateRook UI

The renderer of the desktop app uses Angular 22 with standalone components, signals, and zoneless change detection.
It starts in `src/workspace.ts`. Compiled interface styles and runtime assets are versioned in `../assets/`.
See [the repository layout](../docs/repository-layout.md) for the folders.

## Prerequisites

- Node 24.22.1, pinned in the root `.nvmrc`.
- `npm ci` at the repository root (`ui` is a workspace).

Every command below is run from the repository root. `build` and `test` first copy the files that the interface loads
by URL (`theme-boot.js`, the logo, the marks of apps and services, and the font licenses) into `public/assets`
(`scripts/sync-ui-assets.mjs`).

## Develop

The interface talks to the core only through the desktop app's preload, so run the app to see a change:

```bash
npm run run:v3                       # build the core, the interface and the desktop app, then start it
```

`scripts/workspace-fixtures.mjs` holds synthetic screens for a browser. The
[visual comparison](../docs/workspace.md#visual-comparison) opens each of them.

Icons come from `src/app/kit/icons.generated.ts`, which holds only what the workspace shows, and from
`src/app/workspace/icons.ts`. An unknown name throws while the page renders, so `scripts/ui-assets.test.mjs` checks the
names in the templates.

## Test and build

```bash
npm test -w ui                       # Vitest + jsdom: components and behavior
npm run build -w ui                  # production build into ui/dist/workspace (CSP-friendly: no inline styles or innerHTML)
```
