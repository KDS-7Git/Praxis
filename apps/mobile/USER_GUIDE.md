# Praxis Mobile — user guide

Praxis on your phone. Open it on a commute to see today's plan, tick problems off
as you solve them, catch upcoming contests, and get a reminder before each one
starts. The heavier things — reading articles, writing and running code — open
inside the app as the full web experience.

This guide is for using the app. To install or run it, see [`README.md`](README.md).

---

## The four tabs

Along the bottom:

| Tab | What it's for |
|-----|---------------|
| **◉ Today** | Your plan for today — solve, revise, read. Works offline. |
| **▤ Learn** | Articles, Code Lab, Practice, Interview, Contest analysis, Cyber Range. |
| **◷ Contests** | Upcoming contests and when to be reminded. |
| **☰ Profile** | Your stats, notifications, and which account you're signed in as. |

---

## Today

The screen you'll open most. It shows:

- **Your progress** — how many of today's items you've completed, and the day's
  streak.
- **Focus** — the one topic the plan wants you to lean into today, and why.
- **Solve / Revise / Read** — three checklists:
  - **Solve** — problems picked for you. Tap the title to open the problem in
    your browser.
  - **Revise** — things you solved a while ago that are worth another look, with
    the reason ("solved over a year ago · you haven't touched graphs in 6
    months").
  - **Read** — short articles and references.

**Ticking things off.** Tap the checkbox on the left of any item to mark it done;
tap again to undo. The progress bar updates immediately.

**Items marked "already solved today"** have a dashed checkbox and can't be
toggled — the server saw you get them accepted, so they're done as a matter of
fact, not something to check by hand.

**Want the full plan?** The detailed version — platform mix, decay signals, the
practice drill — is one tap away at the bottom: **Open the full plan**. It opens
inside the Learn area.

### Offline

Today is built to work with no signal.

- Open it underground and it shows the **last version it loaded**, with an amber
  banner: *"Offline — showing data from …"*.
- **Tick items anyway.** Your changes are saved on the phone and the banner tells
  you how many are *waiting to sync*.
- **When you're back online**, everything you ticked syncs automatically — no
  action needed. The banner clears.

Pull down to refresh at any time.

---

## Learn

A menu of everything long-form. Tapping any card opens it as the full web app,
inside the tab — the same reading and coding experience as on desktop, including
diagrams and multi-language code samples, but without a second set of menus
getting in the way.

| Card | What opens |
|------|-----------|
| **Learn** | Tracks, lessons and articles — with diagrams and language tabs. |
| **Code Lab** | The code editor and judge. |
| **Practice** | Timed question sets (the test engine). |
| **Interview mode** | Mock-interview drills. |
| **Contest analysis** | What actually happened in your recent rounds. |
| **Cyber Range** | Hands-on security labs. |

Links that point outside Praxis (a problem on Codeforces, a reference article)
open in your normal browser. Use the phone's back gesture to return.

---

## Contests

Every upcoming contest across your platforms, soonest first. Each row shows the
platform, start time, duration, and how long until it begins. Tap a contest to
open its page.

**Reminders.** Below the list, choose how far ahead you want to be reminded —
**15m, 1h, 3h, 1d** (pick any combination). Praxis sends the reminder as a push
notification.

For reminders to actually arrive you need two things, both in **Profile**:
1. the **push** channel switched on, and
2. this device **registered**.

---

## Profile

- **Your stats** — solved count, streak, active days, acceptance rate, and your
  connected platform handles with their ratings.
- **Notification channels** — switch **push**, **telegram** and **email** on or
  off. A channel the server can't currently deliver is labelled *"not configured
  on the server."*
- **This device** —
  - **Register this device for push** — asks permission, then registers the
    phone so reminders can reach it. If you decline, the app tells you how to
    turn notifications back on in system settings; it won't nag or break.
  - **Send a test push** — confirms delivery is working end to end.
- **Registered devices** — every device signed into this account, with a
  **Remove** action.
- **Switch profile** — tap another account to switch to it. The app reloads with
  that account's data everywhere, including the Learn web views.

> **Note:** if a profile shows *"Notification settings are unavailable for this
> profile"*, that account has activity data but no full account record yet.
> Everything else works; switch to another profile (or create the account) to use
> notification settings.

---

## Notifications

- Reminders are sent by Praxis on a schedule — the app doesn't have to be open.
- **Tapping a reminder** opens the app on the relevant tab (a contest reminder
  lands on **Contests**).
- You control what you receive from **Profile → Notification channels** and
  **Contests → Reminders**.

---

## Quick fixes

| Symptom | Try |
|---------|-----|
| "No connection" on a screen | Check you're online; the phone must reach the backend. Today still shows saved data. |
| Contest reminders never arrive | Profile → turn **push** on **and** **Register this device**, then **Send a test push**. |
| Wrong data / wrong name | Profile → **Switch profile**. |
| A tick didn't seem to save offline | It did — it syncs when you reconnect. The banner shows how many are pending. |
