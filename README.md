# Tab Organizer

A Chrome extension that uses Claude AI to tame tab sprawl. It has two modes:

- **End of day:** type your goal for the day, and it groups your open tabs by topic, surfaces the 10 most important ones, saves a Markdown summary, bookmarks everything in a structured folder, and closes the rest, so you can stop for the day knowing nothing important is lost.
- **Tabs → To-dos:** turns the tabs you keep open as reminders into to-do items in the "Chunk It Down" format (time, filter, Core 4 area, next physical action), ready to paste into a Google Sheet or import into Apple Reminders, so you can close the tabs without losing the reminder.

## Features (End of day)

- **Goal-aware grouping** — tabs are organized by relevance to what you were actually working on
- **Top 10 shortlist** — the most important tabs for your goal, surfaced and pre-selected to keep
- **Markdown summary** — a `.md` report of your session, saved to Downloads
- **Structured bookmarks** — a dated folder tree, one subfolder per topic group
- **Review before closing** — nothing closes until you confirm; adjust the keep/close selection freely

## Features (Tabs → To-dos)

- **Topics first**: tabs are grouped by what they're about (a trip, a purchase, a project, a research thread, a reading pile), not by type of page; each topic shows its tab count, how old its tabs are, its Core 4 area, and whether it's active, upcoming, past or done
- **One decision per topic**: To-do, Save & close, Keep open, or Stale, with Claude's suggestion and reason; any tab can override its topic's decision
- **Stale** means "I don't need this anymore": idle browsing, searches, shopping and articles untouched for 60+ days. Stale tabs get no to-do and are closed, but still bookmarked, all into one separate "Tab Organizer — Stale — <timestamp>" folder
- **Removing a to-do asks what happens to its tabs** (Save & close, Stale or Keep open); removing a topic's last to-do moves the whole topic to that choice
- **Past and finished topics** (a trip that's over, a purchase that's ordered) default to Save & close, never To-do
- **Chunk It Down to-dos** inside each To-do topic, editable: title, next physical action, time (Critical / Important / Later), filter (Do it myself / Delegate / Automate / Eliminate / Defer), Core 4 area (Body / Being / Balance / Business, plus Work kept on its own), estimate, due date when the tab makes one clear
- **Priority-aware**: list your priorities in the popup (remembered between runs); topics that serve them become to-dos
- **No duplicates**: paste your current list in the popup and matching to-dos are left out
- **A live tally** by decision, in topics and tabs, that always adds up to the total
- **One Apply step**: exports (Google Sheet rows, a Reminders JSON file, a Work Markdown file), then bookmarks into one folder per topic, then closes only tabs whose bookmark was confirmed. Every closed tab is bookmarked first; if anything fails, nothing is closed

## Install (unpacked)

1. Open `chrome://extensions` and enable **Developer mode** (top right)
2. Click **Load unpacked** and select this folder
3. Click the toolbar icon → **Settings**, and paste your Anthropic API key (from [console.anthropic.com](https://console.anthropic.com))

## Usage

### End of day

1. Click the toolbar icon and pick **End of day**
2. Type your goal for the day
3. Click **Analyze Tabs** — a review tab opens with your groups and top 10
4. Adjust the selection, then **Download Summary**, **Bookmark All Groups**, and **Close Non-Kept Tabs**

### Tabs → To-dos

1. Click the toolbar icon and pick **Tabs → To-dos**
2. Optionally fill in **My priorities** (kept for next time) and paste your current to-do list into **Anything I already have on my list?** Tick **This window only** to try it on the current window's tabs (otherwise it reads every window)
3. Click **Find to-dos in my tabs** (a few hundred tabs take a minute or two) — a review tab opens with one card per topic
4. For each topic, check or change the decision: **To-do**, **Save & close**, **Keep open** or **Stale**. Edit the to-dos in To-do topics. Click **Show N tabs** to give single tabs their own decision
5. Click **Review & apply**, check the summary, and click **Apply**. It copies the Sheet rows to the clipboard, saves the Reminders and Work files to Downloads, bookmarks every tab it will close into "Tab Organizer — To-dos — <timestamp>" (one subfolder per topic; one-tab topics go into Other), and (Stale tabs go into a separate "Tab Organizer — Stale — <timestamp>" folder), and then closes those tabs

**Google Sheet columns** (pasted without a header, in this order): Item, Area, Core 4, Source, Source date, Suggested time, Suggested filter, How to delegate / automate, Next physical action, Due / target, Est. min, Status, Your time, Your filter, Notes. Source is `Chrome tab`, Source date is today, Status is `Open`, Your time and Your filter are left empty, and Notes holds the tab URLs.

**Reminders JSON** (`tab-todos-YYYY-MM-DD-HHMM.json` in Downloads):

```json
{
  "source": "Tab Organizer",
  "generated_at": "2026-12-05T18:30:00.000Z",
  "items": [
    {
      "title": "Book the car service",
      "notes": "Next: ...\nWhy: ...\nhttps://...",
      "list": "Business",
      "priority": "medium",
      "tags": ["#delegate"],
      "due": null
    }
  ]
}
```

`priority` is `high` / `medium` / `low` for Critical / Important / Later. `tags` holds the filter and is left out for "Do it myself". Work items are never in this file or the Sheet rows; they go only to the Work Markdown download.

## How it works

The extension's service worker collects your open tabs (titles + URLs), sends them to the Claude API (`claude-sonnet-5-5`) with your stated goal, and receives structured JSON (via a tool call) describing the groups, the top 10, and a summary.

In Tabs → To-dos mode it also sends, for each tab, how many days ago it was last opened, its tab group name, and whether it is pinned. Tabs are grouped into topics in batches of about 100, in parallel; a batch that fails is split and retried, and tabs that still can't be sorted go into an "Unsorted" topic that stays open. A final call combines topics about the same subject across batches, removes duplicate to-dos, and drops to-dos already on your pasted list. Every result is validated: unknown tab IDs are dropped, field values are checked, and every tab ends up in exactly one topic. Your API key is stored locally via `chrome.storage.local` and is sent only to `api.anthropic.com` — never to any other service.

## Tests

`node --test` runs the offline tests for Tabs → To-dos mode (`tests/todos-mode.test.mjs`). They replace the Claude API and the Chrome APIs with fakes, so nothing is sent anywhere and no tabs or bookmarks are touched. The requirements for the mode are in `docs/todos-mode-spec.md`.

## Permissions

- `tabs`: read tab titles, URLs and last-opened times; close tabs when you click Close
- `tabGroups`: read the names of your tab groups (Tabs → To-dos mode)
- `bookmarks`: create the bookmark folders
- `downloads`: save the summary and export files
- `storage`: keep your API key locally and hand results to the review page

## Privacy

Tab titles, URLs, and in Tabs → To-dos mode the last-opened age, tab group name, pinned state, your priorities and your pasted to-do list, are sent to the Anthropic API for analysis. Your API key never leaves your device except as the authorization header on requests to Anthropic. No analytics, no third-party servers.
