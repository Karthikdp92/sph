# Staging slot booking: dry run

A dry run of a design for booking a shared staging environment through GitHub
Issues. The release and deploy workflows copy only the shape of a real pipeline
(staging, then a manual approval gate, then production). The deploy step is a
stub that sleeps for 60 seconds.

## What is here

| File | Role |
|---|---|
| `.github/ISSUE_TEMPLATE/staging-slot.yml` | Booking form: branch, start, end, purpose |
| `.github/staging-slot.json` | Settings: time zone, booking hours (`null` = any time for the dry run), maximum length, who can book |
| `.github/scripts/staging-slot.js` | All the logic: checks, booking record, scheduler, deploy check |
| `.github/scripts/staging-slot.test.js` | Unit tests against a stubbed GitHub client: `node --test .github/scripts/staging-slot.test.js` |
| `.github/workflows/staging-slot-events.yml` | Checks a booking when it is opened, edited or closed |
| `.github/workflows/staging-slot-scheduler.yml` | Starts and ends slots every 5 minutes, only while a booking exists |
| `.github/workflows/build-and-deploy.yml` | Deploy stub, with the booking check as the deploy job's first step |
| `.github/workflows/release.yml` | Push to `master`: staging, then `pre-production-approval`, then production |

## Checks

Each check answers a question the design depends on. Mark each one when it has
been seen on GitHub, with a link to the run or issue.

| # | Check | Expected | Result |
|---|---|---|---|
| 1 | GitHub accepts `concurrency.queue: max` | Workflow files show no "Invalid workflow file" error | Pass: Release Pipeline run 48559323451 started; no file errors |
| 2 | Scheduler's first run with no booking | It disables itself (`GITHUB_TOKEN` can disable a workflow) | Pass: run 48559448760 logged "Scheduler disabled." |
| 3 | Book a valid slot | Labelled `slot: planned`, bot record comment, scheduler enabled (`GITHUB_TOKEN` can enable a workflow) | Pass: #1; scheduler re-enabled by `GITHUB_TOKEN` |
| 4 | Book an overlapping slot | Labelled `slot: rejected`, comment links the clash, closed | Pass: #3 refused, links #1 |
| 5 | Edit the slot before it starts | Record updated; an edit into an overlap is refused and the record is kept | Pass: #1 edit applied; #4 edit into overlap refused, record kept |
| 6 | Slot start | Labelled `slot: active`, record frozen, a Build & Deploy run starts on the branch (dispatch with `GITHUB_TOKEN` creates a run) | Pass via "Run now" (run 48563941551). Scheduled ticks did not fire for 20+ min after re-enable |
| 7 | Edit after start | Bot replies that the slot can't be changed; record unchanged | Pass: #1 |
| 8 | Manual Build & Deploy of another branch to staging | Fails at "Check the staging booking" with holder, branch, end time, link | Pass: run 48564473417 |
| 9 | Holder redeploys their branch | Deploys | Pass: run 48564480609 |
| 10 | Push to `master` during the slot | Staging deploy steps skipped, job succeeds with a notice, run waits at `pre-production-approval` | Pass: release run 48564867872, staging steps skipped, notice shown, waiting at approval |
| 11 | Branch behind `master` deployed | Fails at `check-up-to-date`; the slot stays active | Pass: run 48564902543 failed "1 commit(s) behind master"; #1 stayed active |
| 12 | Slot end | Labelled `slot: completed`, closed, `master` deployed to staging, scheduler disables itself | Pass via "Run now" (run 48573237425): #1 completed, #4 marked missed, master deployed, scheduler disabled. No scheduled run fired for 65 min |
| 13 | Close an active slot early | Completed at once, `master` deployed | Pass: #5 closed early, master queued behind the branch deploy |
| 14 | Pinned "Staging schedule" issue | Created and pinned by `GITHUB_TOKEN`, updated only on changes | Pass: #2 created and pinned |
| 15 | Two staging deploys started together | The second waits for the first instead of cancelling it | Pass: 2 runs, then 3 runs (48574875639, 48574883043, 48574891683) ran in turn, none cancelled |
| 16 | Staging environment page after a skipped release deploy | Does GitHub record `master` as deployed to staging even though the steps were skipped? | **Problem**: a skipped release deploy records `master` as a successful staging deployment, and a refused run records a failed one. The environment page shows the wrong branch as live |

## Open: scheduled runs

The scheduler never ran on its schedule. It was pushed at 21:42 SGT, disabled
itself at 21:43, was enabled again by a booking at 21:46, and had no `schedule`
run by 22:51. `cron-probe.yml` has the same cron and is never disabled. If the
probe fires and the scheduler does not, disabling and enabling is what breaks the
schedule, and the scheduler has to stay enabled (the proposal's fallback).

## Moving it to the real repo

- `release.yml` triggers on `master`. The real pipeline uses `main`. The scripts read the
  default branch from the event, so nothing else changes.
- Set `bookingHours` to `{"days":[1,2,3,4,5],"start":"08:00","end":"20:00","label":"Mon–Fri 08:00–20:00 SGT"}`
  and the scheduler cron to `2-59/5 0-12 * * 1-5`.
- Replace the stub deploy step with the real one, and keep the real runners.
