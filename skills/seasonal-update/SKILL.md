---
name: seasonal-update
description: "Refresh a deployed Neighborhood Portal Kit site for a new season or quarter: update the homepage letter, fridge dates, calendar downloads, 1-page printable PDF, translations, and optional synced audio briefing."
---

# Seasonal update workflow

Use this skill when a neighborhood is ready to roll over its pinned homepage update (winter to spring, spring to summer, and so on). For quick one-off notices like a snow plow delay or water shutoff, don't edit code at all: sign in as `board` or `admin` and post straight from the Admin tab.

## Collect the season's real facts

Ask the volunteer for what actually changed this season (3 to 5 bullet points is plenty):

- Any dues, meeting, workday, or neighborhood event dates (and whether dates are confirmed or TBA).
- Seasonal maintenance changes (snow plowing vs mowing, pool opening, pond treatments, paving).
- One or two photos from the neighborhood if they want to swap the hero shot.
- Whether they want to refresh the audio briefing MP3 too, or keep text-only for this issue.

Keep the letter short (under 300 words, roughly a 1-to-2-minute read). Cut corporate HOA filler and state dates, phone numbers, and actions plainly.

## Update the site config

Edit `site.config.json` (or `private/site.config.json`):

1. Update `seasonal.slug`, `seasonal.badge`, `seasonal.title`, `seasonal.dateline`, `seasonal.paragraphs`, `seasonal.fridgeDates` (including `calendarEvent` start/end timestamps for `.ics` buttons), and `seasonal.printTakeaways`.
2. Move last season's highlights into a single concise bullet at the top of `seasonal.archiveItems`.
3. Update `translations` (`es`, `zh`, `hi`) for any enabled non-English languages so the translated letter, dates, and FAQ stay accurate.
4. Swap `branding.heroPhoto` if a new seasonal photo was provided (resize to 1200px wide WebP/JPEG to keep mobile loads fast).

## Optional synced audio briefing

If `podcast.enabled` is `true` and a new MP3 is ready:

1. Save the MP3 under `assets/` (for example `spring-2027-update.mp3`).
2. Measure exact duration (`ffprobe`) and exact byte size (`stat -f%z` on macOS or `stat -c%s` on Linux).
3. Run Whisper with word timestamps (`--word_timestamps True`) against the MP3 and update `podcast.baselineEpisode` (`audioUrl`, `lengthBytes`, `durationSeconds`, `duration`, `pubDate`, `introCue`, `sentenceCues`, and `letterParas`).
4. Verify HTTP 206 byte-range seeking works locally (`curl -sI -H "Range: bytes=0-1023" http://127.0.0.1:8787/assets/<file>.mp3`).

## Build and verify changes

```sh
npm run build
npm run build:pdf
npm run check
```

For a `private/` overlay:

```sh
npm run build -- --config private/site.config.json --out-dir dist
```

Check the rendered homepage letter, print preview (`Cmd+P`), calendar `.ics` buttons, and language switcher before asking the volunteer to confirm deployment.
