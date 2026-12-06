# Tabs → To-dos mode: requirements

This is the single source of truth for the Tabs → To-dos mode. When the requirements change, this file changes. To implement: read this file, compare it with the code, build anything marked **To do** (or anything the code doesn't match), then update the status marks here.

Status marks: **Built** = in the code on `tabs-to-todos` as of the commit that last changed this file · **Built, needs a browser check** = built and covered by the offline tests, not yet tried in Chrome · **To do** = not built yet.

## Why this mode exists

Aaron keeps browser tabs open as reminders, often 200–600 of them. This mode turns them into to-do items for his task list so the tabs can be closed without losing the reminder, and it saves and closes everything else.

His task system is his coach's **Chunk It Down** method. Every to-do has:
- **Time:** `Critical` (ASAP), `Important` (soon, not critical), or `Later` (can wait).
- **Filter:** `Do it myself`, `Delegate`, `Automate`, `Eliminate`, or `Defer`.
- **Core 4 area:** `Body` (health, fitness), `Being` (mind, growth, reading, coaching), `Balance` (family, marriage, home, friends), or `Business` (personal money and admin). Plus `Work` for his job, which is kept apart from personal items everywhere.
- **Next physical action:** the very next concrete step, small enough to start in 10 minutes.

His list is moving from a Google Sheet to Apple Reminders. The extension can't write to Reminders, so it exports files.

## 1. Popup and input (Built)
- The popup offers the to-dos mode alongside the original end-of-day mode. The end-of-day mode is unchanged.
- An optional "My priorities" box (work and personal priorities), remembered between runs. Topics that serve a priority lean toward To-do; unrelated ones lean toward Save & close, Later, Defer or Eliminate.
- An optional "Anything I already have on my list?" box takes his current list, so the mode doesn't suggest duplicates.
- A "This window only" checkbox limits the run to the current window's tabs, for test runs. It is off by default and not remembered, so a full run reads every window. (**Built, needs a browser check**)

## 2. Tab data collected (Built)
Title, URL, `lastAccessed` (shown to the model as age), tab group name (`tabGroups` permission), and pinned state. The existing skip rules apply (`chrome://`, new tabs, and so on).

## 3. Model output: topics first (Built)
- The primary unit is a **topic**: a real-world project, trip, event, purchase, decision or research thread. Group by subject, not by tab type. A vacation's flights, hotel, activities and restaurant articles form one topic.
- Each topic has: `name`, `summary`, `kind` (trip, event, purchase, project, research, reference, reading, admin, other), `state` (active, upcoming, past, done), `core4`, `suggested_decision` (todo, save_close, keep_open, stale), `reason`, `tab_ids`, `stale_tab_ids` (tabs that are stale on their own inside a topic that isn't, such as an old product page in a still-open purchase decision; empty otherwise), and `todos` (zero, one or a few).
- Each to-do has: `title` (verb-first), `next_action`, `core4`, `time`, `filter`, `how`, `due` (only when the tab makes a date clear), `est_min`, `tab_ids`, `confidence` (high, medium, low), and `why`.
- Past or done topics (a trip that's over, something already ordered) never default to To-do.
- A cluster of research tabs toward a decision becomes one to-do naming the outcome, not reading.
- Read-later articles form a "Reading pile" topic with one to-do, "Read: N saved articles", or belong to a research topic.
- **Batching:** batches of about 100 tabs with a concurrency cap and a fallback when a batch fails, then a merge call that combines topics with the same subject across batches, removes duplicate to-dos, and drops to-dos matching the pasted current list (shown on the card as "Already on your list"). As a safety net, the code also combines topics with exactly the same name and to-dos with the same title within a topic.
- **Every tab ID is in exactly one topic.** Unknown IDs are dropped, enums are validated, and anything unclaimed goes to an **Unsorted** topic set to Keep open, with a visible warning.
- `stale` is a `suggested_decision` for topics, and `stale_tab_ids` suggests it for single tabs. The model suggests it for idle browsing, curiosity and shopping tabs untouched for 60+ days with no sign of an open decision: searches, product pages, articles. It suggests Save & close instead for anything he'd plausibly want to find again (a finished trip, documents, receipts). (**Built, needs a browser check**)

## 4. Review page: topic cards (Built)
- The main view is one card per topic: name, tab count, newest and oldest tab age, Core 4 area or Work, kind and state badges, summary, and the suggested decision with its reason.
- Work topics sit in their own Work section.
- **One decision per topic,** as a labeled segmented control (never a checkbox): `To-do | Save & close | Keep open | Stale`.
- Expanding a card lists its tabs. Each tab row has the same control, which overrides the topic's decision for that tab. Tabs the model suggested as stale start with a Stale override.
- Setting a single tab to To-do inside a topic that isn't To-do creates an editable "Follow up" to-do for that tab.
- To-dos are editable inside the card (title, next action, time, filter, area), and the user can add a to-do.
- The sidebar shows a **live tally** of topics and tabs for each decision. It always sums to the total tab count, and any gap is shown in red as "unaccounted". Counts are labeled with units: "items" for to-dos, "tabs" for tabs. The to-do count shows the personal and work split.
- Filters: all, by decision, by Core 4 area, older than 30 days.

### Stale (Built, needs a browser check)
- **Meaning:** "I don't need this anymore." The tab is closed and gets no to-do.
- Stale tabs are still bookmarked, so nothing is lost, but into **one** separate folder, `Tab Organizer — Stale — <timestamp>`, never into topic folders.
- Muted style: grey, with the row title struck through when selected.
- Stale on a topic card sets all its tabs to Stale, and single tabs can be overridden. If all of a topic's tabs are Stale, its to-dos are excluded from export. If only some are, the to-dos stay and those tabs are dropped from their links, except that a to-do whose own tabs are all Stale is excluded too (its card shows "Won't be exported").
- Stale appears in the tally and is listed separately on the Apply summary ("Close 210 stale tabs, bookmarked to the Stale folder").

### Removing a to-do asks about its tabs (Built, needs a browser check)
Without this, Remove would delete only the to-do and the tabs would keep the topic's decision, so a To-do topic with every to-do removed would still save and close its tabs with nothing on the list. Instead:
- Clicking **Remove** shows an inline prompt on that to-do card, never `window.confirm`: "What should happen to its N tabs?" with **Save & close**, **Stale**, **Keep open** and **Cancel**.
- It applies to the to-do's `tab_ids` within this topic that **no other remaining to-do** in the topic uses. If none are left, remove the to-do without asking.
- The choice sets per-tab overrides (`setTabDecision`), then removes the to-do.
- If it was the topic's **last** to-do and the topic is still To-do, switch the topic's decision to the chosen option (`setTopicDecision`) and show a one-line note on the card: "No to-dos left, so the topic is now Save & close."
- A "Follow up" to-do (`forTab`) gets the same prompt for its one tab.
- Guard: any To-do topic with nothing to export shows a visible warning and is listed on the Apply summary.

## 5. Review & apply (Built)
- One **Review & apply** button opens a summary of what will happen: how many personal and work to-dos are added, how many tabs are bookmarked into how many folders, how many stale tabs go to the Stale folder, how many are closed, how many stay open, plus the exports. Once Apply starts, the plan is locked (Back is disabled) so the exports and the closed tabs match the same decisions; a retry skips finished steps and replaces partial bookmark folders.
- **Apply runs in this order, and stops before closing anything if a step fails:**
  1. Exports: Reminders JSON, Google Sheet rows copied to the clipboard (needs a user click, so it may be a separate labeled first step), Work Markdown.
  2. Bookmarks created and each one verified to exist.
  3. Close only the tabs whose bookmark was confirmed.
- Report what happened, including failures.
- **Rule: every tab that is closed is bookmarked first.** There is no close-without-saving option.
- Bookmarks go into `Tab Organizer — To-dos — <timestamp>` with one subfolder per topic; topics that close a single tab share an "Other" subfolder. Stale tabs go into `Tab Organizer — Stale — <timestamp>`, with no subfolders. (Stale folder: **Built, needs a browser check**)

## 6. Export formats (Built)
- **Google Sheet** (tab-separated, pasted under his existing rows), columns in this order: `Item, Area, Core 4, Source, Source date, Suggested time, Suggested filter, How to delegate / automate, Next physical action, Due / target, Est. min, Status, Your time, Your filter, Notes`. Source = `Chrome tab`, Source date = today, Status = `Open`, Your time and Your filter left empty, and the tab URLs in Notes. Personal items only.
- **Reminders JSON** (`tab-todos-YYYY-MM-DD-HHMM.json` in Downloads), one entry per personal to-do: title; notes (next action + how, when there is one + why + URLs); list (= Core 4 area); priority (Critical = high, Important = medium, Later = low); tags (the filter, lowercase with `#`, omitted for "Do it myself"); due. A script on his Mac imports it later.
- **Work Markdown:** Work to-dos only.

## 7. Constraints (Built; keep them)
- Only tab titles, URLs and tab metadata, his priorities, and his pasted current list go to `api.anthropic.com`. No other hosts. The API key stays in `chrome.storage.local`.
- Keep the tool-call JSON, retries, timeouts and validation. The current model (`claude-sonnet-5-5`) rejects forced tool calls, so each request names the tool in the prompt with `tool_choice: auto`, and a reply without the tool call is retried.
- The model name lives in one constant (`MODEL` in `lib/claude-client.js`).
- No `window.confirm`. Nothing closes without the Apply confirmation.
- The README documents the mode and its permissions.

## 8. Tests to run after changes
- `node --test` runs the offline tests in `tests/todos-mode.test.mjs` (fake Claude API and fake Chrome APIs). They cover the items below except the two browser runs, plus tab accounting, the per-tab and per-topic Stale rules, the To-do-with-nothing-to-export guard, the export formats and bookmark verification. Last run: 15 of 15 passed.
- In Chrome: run with **This window only** on a small window first, then on the full set of tabs. (Not yet done for the Stale and Remove changes.)
- A past-trip topic defaults to Save & close, and its tabs land in one bookmark folder.
- A tab set to Stale ends up only in the Stale folder and is closed.
- Removing one of several to-dos, removing the last one, and removing a Follow up each leave the tabs in an explicit state that was chosen.
- The tally sums to the total with all four decisions in use.
- Work on the `tabs-to-todos` branch, commit with a clear message, and don't push until Aaron has tried it.
