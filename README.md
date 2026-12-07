# PR Dashboard

A dashboard for your open JesusFilm/core PRs. It's a static page that calls the GitHub API straight from your browser, so there's no server.

The first time you open it, paste a GitHub token with `repo` scope (`gh auth token` prints the one the GitHub CLI uses). It's stored in that browser's localStorage and sent only to api.github.com. **Forget token** clears it.

## How it works

- **Polling:** every 5s while the tab is visible. It pauses when the tab is hidden and refreshes as soon as you come back.
- **Ready to test:** each card shows a preview link (from the `Deploy Preview (<app>, N/merge)` check) or a stage link. Previews use stage data, so a preview without journeys-admin also links stage admin, for setting up test journeys.
  - Stage readiness: has the `on stage` label → merged into `stage` → stage deploy for the PR's apps/APIs finished.
  - PRs with no preview that still need testing get `on stage` added automatically, once per PR, while the page is open.
- **Tested:** set by a comment you post containing the hidden `<!-- pr-dashboard:tested sha=... -->` marker. **Start test** copies that comment and opens the PR at its comment box, ready to paste. GitHub has no link that pre-fills a PR comment.
  - The tick stays across later commits unless they change app code in files this PR touches.
- **Seals:** every check is stamped on the scroll: red once done, charcoal while it isn't (failing, in conflict, running, open feedback, untested, no reviewer). Open feedback is each unresolved thread plus each review asking for changes on the commit that is still the head, counted in kanji numerals 一 to 十 then 多. CI, conflicts, threads and testing get a kanji seal (`seals/`). Each reviewer and approver gets a seal with their GitHub avatar redrawn as a line drawing, built in the browser (`js/seals.js`). The avatars load from avatars.githubusercontent.com without the token. Hovering a seal names what it stands for; click the 検 seal to see the test record.
- **CI:** while checks run, the row shows how many of the latest commit's checks have finished, e.g. CI running (6/21 checks).
- **Merge queue:** **Merge it** queues the PR straight away, with no confirm; a queued PR shows where it is (in queue, awaiting merge checks, passed, failed, merging) and its position, a progress bar of the queue's own checks finished so far, and an **Undo** that takes it off. If the queue drops a PR you queued with the Merge button here, and every check is stamped, the card says so, names the failed checks and links to the failing job, until you queue it again or push a new commit.
- **Verse:** a verse about work sits above the scrolls, a new one each hour (`js/verses.js`).
- **Your data:** manual overrides and the record of auto-labelled PRs are kept in this browser's localStorage.

## Files

- `index.html`: page and UI
- `js/github.js`: API calls and token storage
- `js/data.js`: queries and caching
- `js/evaluate.js`: checklist and status logic
- `js/backend.js`: builds the state and runs actions
- `js/seals.js`: seal images for finished checks and reviewers
- `js/verses.js`: the verses shown above the scrolls

## Deploying

Run `./deploy.sh` to push changes. It stamps a new version into `index.html` and `version.json`. Open dashboards check `version.json` every minute and when the tab comes back into view. When the version changes they reload with fresh copies of every file, so you don't have to wait out GitHub Pages' 10-minute cache.
