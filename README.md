# Scroll Memory

An Obsidian plugin that drops you back where you stopped reading when you reopen a note, in both reading mode and editing mode.

## Huh?

I read long notes in reading mode, and the plugin I was using only listened for scrolling in editing mode. So it never recorded anything while I read, and it also forgot positions after 14 days. Scroll Memory is my small replacement: scroll position only, both modes, nothing expires. It is one plain `main.js` you can read in a sitting.

## The fun parts

- Works the same in reading and editing mode, and keeps working after you toggle between them.
- Saved positions never expire by default. If you want expiry, there is a setting.
- A link that points at a heading still wins over the saved position, so it will not yank you away from where you meant to go.
- Three commands: restore now, save now, forget this note.
- An optional "confirm each restore" notice that names the line it jumped to, handy for the first day while you decide whether you trust it.
- No build step, no `node_modules`. Edit the file, reload the plugin.

## How?

Scroll events do not bubble but they do capture, so one capture-phase listener on the view container catches whichever scroller is mounted (`.cm-scroller` or `.markdown-preview-view`). Positions are stored as line numbers instead of pixels, so resizing the window or changing fonts does not break them. Restore retries a few times (0, 50, 150, 400 and 900 ms) because the note is often not laid out yet on open. Saves are debounced and writes to `data.json` are coalesced to at most one per second.

Scrolling back to the very top deletes the note's entry instead of storing a zero.

## Run it

Manual install:

1. Download `main.js` and `manifest.json` from the [latest release](../../releases/latest).
2. Put them in `YourVault/.obsidian/plugins/scroll-memory/`.
3. Restart Obsidian and enable **Scroll Memory** under Settings, Community plugins.

Or add `onionviolet/obsidian-scroll-memory` as a beta plugin in BRAT.

Settings: restore on open (on), confirm each restore (off), save delay (400 ms), expire after (0 days, meaning never).

To hack on it:

```bash
node --check main.js
```

That is the whole toolchain. To release, bump `manifest.json`, add the matching row to `versions.json`, and push a tag with the same version. The workflow in `.github/workflows/release.yml` checks they agree and publishes the assets.

## Jank

I have only used it on my own vault, and there are no automated tests beyond the syntax check. It keeps at most 800 saved positions. If you want your cursor restored too, use [Remember cursor position](https://github.com/dy-sh/obsidian-remember-cursor-position) instead, which does that and I deliberately don't.

## License

MIT, see [LICENSE](LICENSE).
