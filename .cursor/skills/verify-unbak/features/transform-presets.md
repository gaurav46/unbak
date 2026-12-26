# Transform Presets

Stewards manage reusable masking presets, inspect which policy columns use each preset, import or export JSON, and create custom presets for later policy authoring.

## Sub-features

- `presets-builtin-list`: Open **Transform Presets** on a fresh live instance and confirm built-in presets render with action and source.
- `presets-create-affordance`: Confirm bootstrap `admin` (holds `catalog:read` and `policies:author`) sees **New preset**, **Import JSON**, and **Export JSON**. **New preset** and **Import JSON** require `policies:author`; **Export JSON** is available with `catalog:read`.

## How to get to it (user POV)

- **Web UI:** Click **Presets** in the navigation rail (`/presets`). Optional `presetId` query param selects a preset.
- **REST API:** `GET/POST /api/transform-presets`, `GET /api/transform-presets/usage`, `GET /api/transform-presets/export`, `POST /api/transform-presets/import`.

## Driving it with Playwright

Preconditions: Live instance started with `.cursor/skills/verify-unbak/scripts/launch.sh` (`--mode live`), `doctor.sh "$STATE_FILE"` exited `0`, `source "$STATE_FILE"` loaded, and signed in as `admin`.

- **Open Transform Presets:** Click `page.getByRole('link', { name: /presets/i })` and assert `page.getByRole('heading', { name: /transform presets/i, level: 1 })`. Wait until `Loading screen…` is gone, then wait until `page.getByRole('heading', { name: 'HIPAA Safe Harbor DOB Shift' })` is visible. The shell heading can render while the list still shows `0 presets`, and `getByText` is not unique once the selected preset detail pane repeats the name.
- **Inspect built-in presets:** Assert `page.getByRole('heading', { name: /transform presets/i, level: 2 })` is visible with a preset count, and that built-in rows such as `HIPAA Safe Harbor DOB Shift` and `Standard Token` appear as `getByRole('button', { name: '…' })` in the preset list. Assert `page.getByRole('button', { name: /new preset/i })`, `page.getByRole('button', { name: /import json/i })`, and `page.getByRole('button', { name: /export json/i })` are visible for bootstrap `admin`. Capture `${PROOF_DIR}/transform-presets.png`. Observable result: a fresh live server seeds built-in presets even before any policy exists.
- **Cross-check via API:** Authenticate as `admin` and `GET ${SERVER_URL}/api/transform-presets`. Observable result: a JSON array of preset records with `name`, `action`, and source metadata.

## Gotchas

- **Nav accessible name:** The rail shows **Presets**; the accessible name is **Transform Presets**. Prefer `/presets/i` or `/transform presets/i`, not a SKILL Drive regex that omits this screen.
- **Permission gate:** Users without `catalog:read` see a permission notice instead of the preset list. Users with `catalog:read` but without `policies:author` can export, but **New preset** and **Import JSON** stay hidden.
