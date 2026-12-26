# Canvas to Google Tasks sync

Copies your Canvas assignments into Google Tasks, one list per course, and checks for changes every hour. It runs in your own Google account using Google Apps Script. It can also add the events to Google Calendar.

## Setup

You do not need the "Deploy" button.

1. Go to [script.google.com](https://script.google.com) and click **New project**.
2. Delete everything in `Code.gs`, paste in all of [`canvas_sync.gs`](canvas_sync.gs) and click **Save**.
3. Click **+** next to **Services**, choose **Google Tasks API** and click **Add**.
4. In Canvas, open **Calendar > Calendar Feed** and copy the link.
5. In Apps Script, open **Project Settings** (gear icon). Check the time zone. Under **Script properties**, add:
   - Property: `CANVAS_ICS_URL`
   - Value: your Canvas link
6. Back in the **Editor**, pick `detectCourses` in the function dropdown and click **Run**.
7. Allow all the permissions. If you see "Google hasn't verified this app", click **Advanced**, then **Go to (your project name)**. Only do this for code you trust.
8. Your course names appear in the log.
9. Pick `setup` in the dropdown and click **Run**.

**Keep your Canvas link private.** Anyone with it can read your calendar. Never paste it into the code or commit it.

## Settings

All optional. Edit them in `CONFIG` at the top of the script, then save.

| Setting | What it does | Example |
|---|---|---|
| `COURSES` | Sync only these courses (empty means all) | `['ECE 110', 'MATH 241']` |
| `EXCLUDE_COURSES` | Skip these courses | `['MATH 241']` |
| `EXCLUDE_TITLE_CONTAINS` | Skip titles containing these words | `['attendance']` |
| `ONLY_ASSIGNMENTS` | Skip other calendar events | `true` |
| `CALENDAR_ID` | Also add events to this Google Calendar | `''` (off) |

## Good to know

- Canvas only shares the last 30 days of past work.
- Submitted assignments still show as open. Tick them off yourself.
- A task you delete comes back on the next sync. Tick it off instead.
- Google Tasks has no due times. The exact time is in each task's notes.

## Stopping

In Apps Script, open **Triggers** (clock icon) and delete the `syncCanvasToTasks` trigger. Your existing tasks stay.

## Troubleshooting

| Message or problem | Fix |
|---|---|
| Tasks API is not enabled | Repeat step 3 |
| Missing Script Property | Check the name in step 5 exactly |
| Canvas feed fetch failed | Copy your Canvas link again |
| Nothing synced | Canvas may have no recent or upcoming work |
