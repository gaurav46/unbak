# Stakeholder deck

`unbak-plan.html` is a self-contained slide viewer for the plan. Open it in a browser.
Use ← → or click to move, **N** for speaker notes, **P** to print or save as PDF.

Edit the slides in `source/` (`deck.json` for order and fonts, `deck.css` for shared styles,
`slides/<id>.html` with one `<section>` per slide and notes in `<aside>`), then rebuild:

```bash
python3 docs/deck/build.py
```

Fonts load from Google Fonts; offline, the viewer falls back to Arial.
