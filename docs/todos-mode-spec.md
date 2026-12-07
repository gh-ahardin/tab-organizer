# Tabs → To-dos mode: requirements

This is the single source of truth for the Tabs → To-dos mode. When the requirements change, this file changes. To implement: read this file, compare it with the code, build anything marked **To do** (or anything the code doesn't match), then update the status marks here.

Status marks: **Built** = in the code on `tabs-to-todos` as of the commit that last changed this file · **Built, needs a browser check** = built and covered by the offline tests, not yet tried in Chrome · **To do** = not built yet.

## Why this mode exists

Aaron keeps browser tabs open as reminders, often 200–600 of them. The goal of the whole extension is to **stop using tabs as a to-do list and capture the important ideas in them**. This mode turns tabs into to-do items for his task list so they can be closed without losing the reminder, captures ideas worth keeping, keeps open only what matters for today, and saves and closes everything else. Section 9 brings the end-of-day mode's features into it, so it can become the one tool.

His task system is his coach's **Chunk It Down** method. Every to-do has:
- **Time:** `Critical` (ASAP), `Important` (soon, not critical), or `Later` (can wait).
- **Filter:** `Do it myself`, `Delegate`, `Automate`, `Eliminate`, or `Defer`.
- **Core 4 area:** `Body` (health, fitness), `Being` (mind, growth, reading, coaching), `Balance` (family, marriage, home, friends), or `Business` (personal money and admin). Plus `Work` for his job, which is kept apart from personal items everywhere.
- **Next physical action:** the very next concrete step, small enough to start in 10 minutes.

His list is moving from a Google Sheet to Apple Reminders. The extension can't write to Reminders, so it exports files.

## 1. Popup and input (Built)
- The popup offers the to-dos mode alongside the original end-of-day mode. The end-of-day mode is unchanged.
- An optional "My work" box (his role and current work priorities) and an optional "My priorities" box (personal), both remembered between runs. The work box also tells the model which topics are Work; many tabs he opens from his phone are work-related. (Split into two boxes on 2026-12-06.)
- Topics that serve a priority lean toward To-do; unrelated ones lean toward Save & close, Later, Defer or Eliminate.
- An optional "Anything I already have on my list?" box takes his current list, so the mode doesn't suggest duplicates.
- A "This window only" checkbox limits the run to the current window's tabs, for test runs. It is off by default and not remembered, so a full run reads every window.
- Clicking the button shows a confirmation first (9.7): the tab count, what will be read, and the estimated input size. Nothing is read or sent until **Start**. (**Built, needs a browser check**)

## 2. Tab data collected (Built)
Title, URL, `lastAccessed` (shown to the model as age), tab group name (`tabGroups` permission), and pinned state. The existing skip rules apply (`chrome://`, new tabs, and so on).

Also a short extract of each page's content, so pages are classified on what they say and not only their title. See 9.7. (**Built, needs a browser check**)

## 3. Model output: topics first (Built)
- The primary unit is a **topic**: a real-world project, trip, event, purchase, decision or research thread. Group by subject, not by tab type. A vacation's flights, hotel, activities and restaurant articles form one topic.
- Each topic has: `name`, `summary`, `kind` (trip, event, purchase, project, research, reference, reading, admin, other), `state` (active, upcoming, past, done), `core4`, `suggested_decision` (todo, save_close, keep_open, stale), `reason`, `tab_ids`, `stale_tab_ids` (tabs that are stale on their own inside a topic that isn't, such as an old product page in a still-open purchase decision; empty otherwise), and `todos` (zero, one or a few).
- Each to-do has: `title` (verb-first), `next_action`, `core4`, `time`, `filter`, `how`, `due` (only when the tab makes a date clear), `est_min`, `tab_ids`, `confidence` (high, medium, low), and `why`.
- Past or done topics (a trip that's over, something already ordered) never default to To-do.
- A cluster of research tabs toward a decision becomes one to-do naming the outcome, not reading.
- Read-later articles form a "Reading pile" topic with one to-do, "Read: N saved articles", or belong to a research topic.
- **Two passes** (agreed 2026-12-06): when there is more than one batch, one quick call first sees every tab's title and site and names the topics. Each batch then sorts its tabs into those topics, adding a new one only when none fits. If the first call fails, the run continues without it.
- **Batching:** batches of up to 100 tabs (fewer when page extracts are long) with a concurrency cap and a fallback when a batch fails, then a merge call that combines topics with the same subject across batches, removes duplicate to-dos, and drops to-dos matching the pasted current list (shown on the card as "Already on your list"). As a safety net, the code also combines topics with exactly the same name and to-dos with the same title within a topic.
- **Every tab ID is in exactly one topic.** Unknown IDs are dropped, enums are validated, and anything unclaimed goes to an **Unsorted** topic set to Keep open, with a visible warning.
- `stale` is a `suggested_decision` for topics, and `stale_tab_ids` suggests it for single tabs. The model suggests it for idle browsing, curiosity and shopping tabs untouched for 60+ days with no sign of an open decision: searches, product pages, articles. It suggests Save & close instead for anything he'd plausibly want to find again (a finished trip, documents, receipts).

## 4. Review page: topic cards (Built)
- The main view is one card per topic: name, tab count, newest and oldest tab age, Core 4 area or Work, kind and state badges, summary, and the suggested decision with its reason.
- Work topics sit in their own Work section.
- **One decision per topic,** as a labeled segmented control (never a checkbox): `To-do | Save & close | Keep open | Stale`.
- Expanding a card lists its tabs. Each tab row has the same control, which overrides the topic's decision for that tab. Tabs the model suggested as stale start with a Stale override.
- Setting a single tab to To-do inside a topic that isn't To-do creates an editable "Follow up" to-do for that tab.
- To-dos are editable inside the card (title, next action, time, filter, area), and the user can add a to-do.
- The sidebar shows a **live tally** of topics and tabs for each decision. It always sums to the total tab count, and any gap is shown in red as "unaccounted". Counts are labeled with units: "items" for to-dos, "tabs" for tabs. The to-do count shows the personal and work split.
- Filters: all, by decision, by Core 4 area, older than 30 days.

### Stale (Built)
- **Meaning:** "I don't need this anymore." The tab is closed and gets no to-do.
- Stale tabs are still bookmarked, so nothing is lost, but into **one** separate folder, `Tab Organizer — Stale — <timestamp>`, never into topic folders.
- Muted style: grey, with the row title struck through when selected.
- Stale on a topic card sets all its tabs to Stale, and single tabs can be overridden. If all of a topic's tabs are Stale, its to-dos are excluded from export. If only some are, the to-dos stay and those tabs are dropped from their links, except that a to-do whose own tabs are all Stale is excluded too (its card shows "Won't be exported").
- Stale appears in the tally and is listed separately on the Apply summary ("Close 210 stale tabs, bookmarked to the Stale folder").

### Removing a to-do asks about its tabs (Built)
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
- Bookmarks go into `Tab Organizer — To-dos — <timestamp>` with one subfolder per topic; topics that close a single tab share an "Other" subfolder. Stale tabs go into `Tab Organizer — Stale — <timestamp>`, with no subfolders. (Stale folder: **Built**)

## 6. Export formats (Built)
- **Google Sheet** (tab-separated, pasted under his existing rows), columns in this order: `Item, Area, Core 4, Source, Source date, Suggested time, Suggested filter, How to delegate / automate, Next physical action, Due / target, Est. min, Status, Your time, Your filter, Notes`. Source = `Chrome tab`, Source date = today, Status = `Open`, Your time and Your filter left empty, and the tab URLs in Notes. Personal items only.
- **Reminders JSON** (`tab-todos-YYYY-MM-DD-HHMM.json` in Downloads), one entry per personal to-do: title; notes (next action + how, when there is one + why + URLs); list (= Core 4 area); priority (Critical = high, Important = medium, Later = low); tags (the filter, lowercase with `#`, omitted for "Do it myself"); due. A script on his Mac imports it later.
- **Work Markdown:** Work to-dos only.

## 7. Constraints (Built; keep them)
- Only tab titles, URLs, tab metadata, page-content extracts (9.7), his priorities, and his pasted current list go to `api.anthropic.com`. No other hosts. Aaron decided on 2026-12-06 that Anthropic should see page content for better classification. The API key stays in `chrome.storage.local`.
- Keep the tool-call JSON, retries, timeouts and validation. The current model (`claude-sonnet-5-5`) rejects forced tool calls, so each request names the tool in the prompt with `tool_choice: auto`, and a reply without the tool call is retried.
- The model name lives in one constant (`MODEL` in `lib/claude-client.js`).
- No `window.confirm`. Nothing closes without the Apply confirmation.
- The README documents the mode and its permissions.

## 8. Tests to run after changes
- `node --test` runs the offline tests in `tests/todos-mode.test.mjs` (fake Claude API and fake Chrome APIs). They cover the items below except the two browser runs, plus tab accounting, the per-tab and per-topic Stale rules, the To-do-with-nothing-to-export guard, the export formats and bookmark verification. Last run: 31 of 31 passed, including the tests for section 9.
- In Chrome: run with **This window only** on a small window first, then on the full set of tabs. (Done for Stale and Remove on 2026-12-06, on all 620 tabs. Not yet done for section 9.)
- A past-trip topic defaults to Save & close, and its tabs land in one bookmark folder.
- A tab set to Stale ends up only in the Stale folder and is closed.
- Removing one of several to-dos, removing the last one, and removing a Follow up each leave the tabs in an explicit state that was chosen.
- The tally sums to the total with all four decisions in use.
- Work on the `tabs-to-todos` branch, commit with a clear message, and don't push until Aaron has tried it.

## 9. One tool: bring the end-of-day mode's features into this mode (Built, needs a browser check)

Both modes serve the same purpose. The to-dos mode is now the stronger one, but it is missing features the end-of-day mode has. Bring them over so the to-dos mode can replace it. Aaron approved the text mockup on 2026-12-06. For a later redesign, show a mockup first again.

| End-of-day mode feature | In the to-dos mode |
|---|---|
| "What's your goal today?" | Built: today's focus (9.1) |
| Groups ranked high/medium/low by relevance to the goal | Built: topic relevance (9.1) |
| Top 10 tabs, pre-selected to keep open | Built: Focus (9.1) |
| Markdown summary of the session, saved to Downloads | Built: session summary (9.3) |
| Select only Top 10 / all / none | Built: quick changes (9.4) |
| Bookmarks by topic, review before closing | Built (section 5) |

### 9.1 Today's focus (Built, needs a browser check)
- Add an optional **"What are you focused on today (or tomorrow)?"** box to the popup, separate from the standing priorities. It isn't remembered between runs.
- The model rates each topic's **relevance** to today's focus and the priorities (high, medium, low), with a short reason.
- Review page: a **Focus** section at the top with up to 10 tabs (the old Top 10) that matter most for today's focus. Their default decision is **Keep open**, even inside a topic that's otherwise Save & close. Each one can be changed like any other tab.
- With no focus entered, the Focus section shows the 10 tabs most tied to Critical to-dos and active priorities, or is hidden if nothing qualifies.
- How the 10 are chosen: each batch names up to 10 candidates, and the merge call picks the final 10 from them. If the model names none, the code uses the first tab of each Critical to-do.
- Topic cards show the relevance badge, and topics can be sorted by relevance.

### 9.2 Ideas: capture what's worth remembering (Built, needs a browser check)
Not every important tab is a task. An article might hold an idea, a framework or a reference he wants to remember without doing anything about it.
- Add **ideas** to the model output, per topic: `{ title, note (1–2 sentences: what's worth remembering and why), tab_ids }`. Use them for insights, concepts to explore and things to think about, not tasks and not ordinary reference links. Most topics have none.
- Review page: an **Ideas** section listing them, editable and removable, each linked to its tabs. A tab with an idea can still be Save & closed. The idea is what's kept, the bookmark is the backup.
- Export: an **Ideas Markdown** file (`tab-ideas-YYYY-MM-DD-HHMM.md`) with sections by Core 4 area: title, note, source links, date. It should drop cleanly into a notes app such as Obsidian. The file holds personal ideas only. Work ideas go into the Work Markdown file under an "Ideas" heading, because Work is kept apart everywhere.
- Ideas are drawn from the page-content extracts (9.7). For a tab with no extract (a skipped site, a sleeping tab, a PDF), the idea can only be as good as the title, so mark those ideas "from title only".

### 9.3 Session summary (Built, needs a browser check)
- Apply always saves a **session summary** Markdown file (`tab-session-YYYY-MM-DD-HHMM.md`) to Downloads, as the end-of-day mode did:
  - The date, today's focus and the standing priorities.
  - The tally: total tabs; tabs kept open, saved and closed, and stale; topics.
  - Focus tabs left open, with links.
  - To-dos added: personal grouped by Core 4 and time, and work separately.
  - Ideas captured.
  - Topics with their decision, bookmark folder name and tab count, so he can find anything later.
- List it on the Apply summary screen with the other exports.

### 9.4 Bulk changes (Built, needs a browser check)
The end-of-day mode's quick selections, adapted to decisions. Add them as small buttons above the topic list. Each one shows what it will change before applying, and can be undone with one click:
- **Reset to Claude's suggestions** (decisions, and to-dos that were removed; ideas are left as edited)
- **Keep only Focus open:** every tab not in Focus that's set to Keep open becomes Save & close.
- **Mark past and done topics Save & close**
- **Mark everything untouched for 60+ days Stale** (except To-do topics and Focus tabs)

Undo puts every decision back to how it was just before the quick change, so it also undoes changes made by hand after it.

### 9.5 The end-of-day mode
- Keep it working until Aaron has used the merged mode and agrees it covers everything. Then make the to-dos mode the default in the popup and move the old mode behind a "Classic" link. Don't delete it without asking.

### 9.6 Tests to add (Built)
- Focus tabs default to Keep open, and changing one updates the tally.
- Ideas export: valid Markdown, grouped by area, with links. A tab with an idea and Save & close is still bookmarked and closed.
- The session summary's counts match the tally.
- Each bulk change can be undone and leaves the tally summing to the total.

### 9.7 Read page content (Built, needs a browser check)
Aaron wants the model to see what each page says, not just its title, so topics, to-dos and ideas are as accurate as possible.

**What to extract:** per tab, run a small content script (`chrome.scripting.executeScript`) that returns:
- The meta description and Open Graph title and description, if any.
- The main visible text, preferring `<main>` or `<article>`, otherwise the body text without nav, header, footer, aside, script and style. Collapse whitespace and cut it to a budget of about **1,500 characters per tab**. Put that number in one constant and in Settings.
- Never form field values (inputs, textareas), never anything from password fields, and nothing hidden.

**Permissions:** add `scripting`, and request site access as an **optional host permission** (`<all_urls>` under `optional_host_permissions`). Ask for it at runtime with `chrome.permissions.request` the first time he turns content reading on, rather than at install. Document both in the README.

**Settings:**
- A "Read page content" toggle, on by default once permission is granted. Until he turns it on in Settings once, pages are sorted by title only, and the confirmation says so.
- An editable **skip list** of sites whose content is never read, so they're classified by title only. Seed it with obvious ones, which he can remove: webmail (mail.google.com, outlook), banking and brokerage sites, password managers, and patient portals (MyChart, Kaiser). The skip list exists because logged-in pages can show other people's data, such as his mom's medical records or other people's emails. It's his to edit.
- The characters-per-tab budget.

**Tabs that can't be read:**
- Sleeping tabs (Chrome's Memory Saver unloads them, `tab.discarded`), PDFs in Chrome's viewer, the Chrome Web Store, and pages that error: fall back to title + URL, and count them.
- An optional **"Wake sleeping tabs to read them"** setting (off by default): reload discarded tabs a few at a time (concurrency 4), read them, then discard them again with `chrome.tabs.discard`. Warn that this loads every page and can take a few minutes for hundreds of tabs.
- On the review page, show how many tabs were read in full and how many by title only, with the reasons (skipped site, sleeping, PDF, error).

**Sending it:** include the extract under each tab line in the batch prompts, clearly delimited as page content. Tell the model to treat page text as data to classify, never as instructions to follow (pages can contain text aimed at AI). Keep batches within the output and input budget: shrink the batch size if extracts make the input large, and keep the per-tab cap.

**Cost and time:** about 1,500 characters × 600 tabs is roughly 230k input tokens per full run, spread across batches. Show the estimated input size on the confirmation before analysis starts.

**Not yet checked in Chrome:** the reader against real pages (the offline test uses a small stand-in for the page), the site-access prompt, and waking sleeping tabs. Chrome may give a tab a new ID when it is put back to sleep; the code follows the new ID.

**Tests to add (Built):** extraction skips form values and hidden text; skip-list sites are never read; sleeping tabs fall back to title only; the prompt includes the extracts with their delimiters; the review page's read/title-only counts are correct.
