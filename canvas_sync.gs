/**
 * Canvas -> Google Tasks sync
 *
 * Copies assignments from your Canvas calendar into Google Tasks,
 * one list per course, and checks for changes every hour.
 * You do NOT need the "Deploy" button.
 *
 * SETUP
 *
 * 1. Create the project
 *    - Go to https://script.google.com and click "New project".
 *    - Give it a name, such as "Canvas Sync".
 *    - Delete everything in Code.gs, paste in this whole file, click Save.
 *
 * 2. Turn on Google Tasks
 *    - In the left sidebar, click + next to "Services".
 *    - Choose "Google Tasks API" and click "Add".
 *
 * 3. Get your Canvas link
 *    - In Canvas, open "Calendar", then click "Calendar Feed".
 *    - Copy the link. Keep it private: anyone with it can read your calendar.
 *
 * 4. Save the link
 *    - In Apps Script, open "Project Settings" (gear icon).
 *    - Check that the time zone is right.
 *    - Under "Script properties", click "Add script property".
 *        Property: CANVAS_ICS_URL
 *        Value:    your Canvas link
 *    - Click "Save script properties". Do not paste the link into the code.
 *
 * 5. Check your courses
 *    - Go back to "Editor" (< > icon).
 *    - In the function dropdown at the top, pick detectCourses, click "Run".
 *    - Allow the permissions when asked, ticking all of them.
 *    - If you see "Google hasn't verified this app", click "Advanced", then
 *      "Go to (your project name)". Only do this for code you trust.
 *    - Your course names appear in the log at the bottom.
 *
 * 6. Choose courses (optional)
 *    - To sync only some, add their names to COURSES below, then Save.
 *
 * 7. Start syncing
 *    - Pick setup in the function dropdown and click "Run".
 *
 * 8. Check it worked
 *    - Open Google Tasks and look for your course lists.
 *    - "Triggers" (clock icon) should show syncCanvasToTasks.
 *
 * TO STOP: delete that trigger. Existing tasks stay where they are.
 *
 * IF SOMETHING GOES WRONG
 *    - "Tasks API is not enabled": repeat step 2.
 *    - "Missing Script Property": check the name in step 4 exactly.
 *    - "Canvas feed fetch failed": copy your Canvas link again.
 *    - Nothing synced: Canvas may have no recent or upcoming work.
 *
 * GOOD TO KNOW
 *    - Canvas only shares the last 30 days of past work.
 *    - Submitted assignments still show as open. Tick them off yourself.
 *    - A task you delete comes back on the next sync. Tick it off instead.
 *    - Google Tasks has no due times; the exact time is in each task's notes.
 */

const CONFIG = {
  // ===== YOUR SETTINGS =====
  // Courses to sync, as detectCourses() prints them. Empty = all.
  // Example: ['ECE 110', 'MATH 241']
  COURSES: [],
  // Courses to skip.
  EXCLUDE_COURSES: [],
  // Skip titles containing these words. Example: ['attendance', 'office hours']
  EXCLUDE_TITLE_CONTAINS: [],
  // true = assignments only, no other calendar events.
  ONLY_ASSIGNMENTS: false,

  // ===== ADVANCED: optional Google Calendar =====
  // Calendar ID to also add events to. '' = off.
  CALENDAR_ID: '',
  // Reminder before each calendar event.
  REMINDER_MINUTES: 60,

  // ===== ADVANCED: leave as is =====
  DEFAULT_LIST: 'Canvas',
  LIST_PREFIX: '',
  TIME_ZONE: Session.getScriptTimeZone(),
  PAST_DAYS: null,
  FUTURE_DAYS: null,
};

const META_MARKER = '\n[canvas-sync] ';

const STATE_PREFIX_ = 'CAL_';

const IGNORE_PREFIXES_ = {
  sec: true, lab: true, disc: true, room: true, hall: true,
  crn: true, week: true, part: true, unit: true, mod: true,
  quiz: true, exam: true, test: true, term: true, open: true,
  fall: true, spring: true, summer: true, winter: true,
};

function setup() {
  if (typeof Tasks === 'undefined') {
    throw new Error('Google Tasks API is not enabled. Click Services (+) ' +
      'in the left sidebar and add the Google Tasks API.');
  }
  getSecret_('CANVAS_ICS_URL'); // throws with a clear message if missing
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncCanvasToTasks') {
      ScriptApp.deleteTrigger(t);
    }
  });
  ScriptApp.newTrigger('syncCanvasToTasks')
    .timeBased()
    .everyHours(1)
    .create();
  console.log('Setup complete. Hourly trigger installed.');
  syncCanvasToTasks();
}

// Lists the courses found in your feed. Changes nothing.
function detectCourses() {
  const events = fetchCanvasEvents_();
  const found = {};
  const otherSamples = [];

  events.forEach(function (ev) {
    const summary = unescapeText_((ev.SUMMARY || {}).value || '').trim();
    const tag = courseTag_(summary);
    if (!tag) return;
    const uid = ((ev.UID || {}).value || '').trim();
    const isAssignment = uid.indexOf('event-assignment-') === 0;

    if (!found[tag.label]) {
      found[tag.label] = { total: 0, assignments: 0, other: 0 };
    }
    found[tag.label].total++;
    if (isAssignment) {
      found[tag.label].assignments++;
    } else {
      found[tag.label].other++;
      if (otherSamples.length < 5) {
        const prefix = uid ? uid.split('-').slice(0, 2).join('-') : 'no-uid';
        otherSamples.push('[' + prefix + '] ' + tag.base + ' (' + tag.label + ')');
      }
    }
  });

  const labels = Object.keys(found).sort();
  console.log('Courses detected (' + labels.length + '):');
  labels.forEach(function (label) {
    const info = found[label];
    console.log('  ' + label + '  (' + info.total + ' events: ' +
      info.assignments + ' assignments, ' + info.other + ' other)');
  });
  if (otherSamples.length) {
    console.log('Sample non-assignment events:');
    otherSamples.forEach(function (s) {
      console.log('  ' + s);
    });
  }
  console.log('Use CONFIG.COURSES (allowlist), CONFIG.EXCLUDE_COURSES (blocklist), ' +
    'CONFIG.ONLY_ASSIGNMENTS, or CONFIG.EXCLUDE_TITLE_CONTAINS to customize.');
  return labels;
}

function syncCanvasToTasks() {
  return withLock_(function () {
    try {
      const started = new Date();
      const events = fetchCanvasEvents_();
      const specs = buildSpecs_(events);
      const feedUids = feedUids_(events);
      console.log('Canvas events kept: ' + specs.length);

      const lists = ensureLists_(specs);
      const existing = readExistingTasks_(); // uid -> record
      const seen = {};
      let created = 0, updated = 0, unchanged = 0, removed = 0;

      specs.forEach(function (spec) {
        seen[spec.uid] = true;
        const rec = existing[spec.uid];
        if (!rec) {
          createTask_(lists[spec.label], spec);
          created++;
        } else if (rec.hash !== spec.hash) {
          updateTask_(rec, spec);
          updated++;
        } else {
          unchanged++;
        }
      });

      // Tasks whose Canvas event vanished: delete only if still open
      // and due in the future. Completed and past tasks are history; keep them.
      // "Vanished" means gone from the feed itself, not just filtered out
      // by CONFIG. An empty feed removes nothing.
      Object.keys(existing).forEach(function (uid) {
        if (!events.length || seen[uid] || feedUids[uid]) return;
        const rec = existing[uid];
        if (rec.completed) return;
        if (rec.due && rec.due.getTime() < started.getTime()) return;
        Tasks.Tasks.remove(rec.listId, rec.taskId);
        removed++;
      });

      if (CONFIG.CALENDAR_ID && events.length) {
        reconcileCalendar_(specs, feedUids, started);
      }
      console.log('Tasks sync done. created=' + created +
        ' updated=' + updated + ' unchanged=' + unchanged +
        ' removed=' + removed);
      clearFailureNotice_();
    } catch (err) {
      notifyFailure_(err);
      throw err;
    }
  });
}

/* ---------------- Specs from Canvas ---------------- */

function eventUid_(ev) {
  const summary = unescapeText_((ev.SUMMARY || {}).value || '').trim();
  return ((ev.UID || {}).value || '').trim() ||
    hash_(summary + '|' + ((ev.DTSTART || {}).value || ''));
}

function feedUids_(events) {
  const uids = {};
  events.forEach(function (ev) { uids[eventUid_(ev)] = true; });
  return uids;
}

// PAST_DAYS / FUTURE_DAYS import window.
function inWindow_(ev) {
  if (CONFIG.PAST_DAYS === null && CONFIG.FUTURE_DAYS === null) return true;
  const start = parseIcsDate_(ev.DTSTART);
  if (!start) return false;
  const t = (parseIcsDate_(ev.DTEND) || start).date.getTime();
  const now = Date.now();
  if (CONFIG.PAST_DAYS !== null && t < now - CONFIG.PAST_DAYS * 86400000) return false;
  if (CONFIG.FUTURE_DAYS !== null && t > now + CONFIG.FUTURE_DAYS * 86400000) return false;
  return true;
}

function buildSpecs_(events) {
  const wanted = CONFIG.COURSES.map(function (c) {
    return c.toUpperCase();
  });
  const excluded = CONFIG.EXCLUDE_COURSES.map(function (c) {
    return c.toUpperCase();
  });
  const mutedWords = CONFIG.EXCLUDE_TITLE_CONTAINS.map(function (w) {
    return w.toLowerCase();
  }).filter(Boolean);

  const specs = [];
  const seenUids = {};
  events.filter(inWindow_).forEach(function (ev) {
    const spec = eventToSpec_(ev);
    if (!spec) return;
    if (seenUids[spec.uid]) return;

    const upperLabel = spec.label.toUpperCase();
    if (wanted.length && wanted.indexOf(upperLabel) === -1) return;
    if (excluded.length && excluded.indexOf(upperLabel) !== -1) return;
    if (CONFIG.ONLY_ASSIGNMENTS && !spec.isAssignment) return;

    if (mutedWords.length) {
      const lowerTitle = spec.title.toLowerCase();
      const skip = mutedWords.some(function (w) {
        return lowerTitle.indexOf(w) !== -1;
      });
      if (skip) return;
    }

    seenUids[spec.uid] = true;
    specs.push(spec);
  });
  return specs;
}

function eventToSpec_(ev) {
  const summary = unescapeText_((ev.SUMMARY || {}).value || '').trim();
  if (!summary) return null;
  const tag = courseTag_(summary);
  if (!tag) return null;

  const uid = eventUid_(ev);
  const startInfo = parseIcsDate_(ev.DTSTART);
  if (!startInfo) return null;
  const endInfo = parseIcsDate_(ev.DTEND) || startInfo;
  const start = startInfo.date;
  const end = endInfo.date.getTime() < start.getTime() ? start : endInfo.date;

  const rawDesc = unescapeText_((ev.DESCRIPTION || {}).value || '');
  const evUrl = ((ev.URL || {}).value || '').trim();
  const linkMatch = rawDesc.match(/https?:\/\/[^\s)]+/);
  const link = evUrl || (linkMatch ? linkMatch[0].replace(/[.,;>\]]+$/, '') : '');
  const desc = rawDesc.replace(/\s+/g, ' ').trim().slice(0, 1000);

  const spec = {
    uid: uid,
    title: tag.base,
    label: tag.label,
    isAssignment: uid.indexOf('event-assignment-') === 0,
    start: start,
    end: end,
    allDay: startInfo.allDay,
    dateStr: startInfo.dateStr || '',
    link: link,
    description: desc,
  };
  spec.hash = hash_(JSON.stringify([
    spec.title, spec.label, start.getTime(), end.getTime(),
    spec.allDay, desc, link,
  ]));
  return spec;
}

// Turns the trailing [course_tag] into a short label such as "ECE 110".
function courseTag_(summary) {
  if (!summary) return null;
  const m = summary.match(/^(.*?)\s*\[([^\]]+)\]\s*$/);
  if (!m) {
    return { base: summary, label: CONFIG.DEFAULT_LIST };
  }
  const base = m[1]
    .replace(/\s*\([^)]*\b(?:CRN\s*\d+|(?:Fall|Spring|Summer|Winter)\s+\d{4})\b[^)]*\)/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim() || m[1].trim() || summary;

  const rawTag = m[2].trim();
  const cleaned = rawTag
    .replace(/^(?:fall|spring|summer|winter)[\s_\-]*\d{4}[\s_\-]*/i, '')
    .trim();
  const lower = cleaned.toLowerCase();

  const re = /([a-z]{2,5})[\s_\-]*(\d{3})(?![0-9])/g;
  let cm;
  while ((cm = re.exec(lower)) !== null) {
    if (cm.index > 0 && /[a-z]/.test(lower[cm.index - 1])) continue;
    if (IGNORE_PREFIXES_[cm[1]]) continue;
    return { base: base, label: cm[1].toUpperCase() + ' ' + cm[2] };
  }

  return { base: base, label: cleaned || rawTag };
}

function fetchCanvasEvents_() {
  const url = getSecret_('CANVAS_ICS_URL').trim()
    .replace(/^webcal:/i, 'https:');
  const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) {
    throw new Error('Canvas feed fetch failed: HTTP ' +
      res.getResponseCode() +
      '. Check that CANVAS_ICS_URL is your full Canvas calendar link.');
  }
  const body = res.getContentText();
  if (body.indexOf('BEGIN:VCALENDAR') === -1) {
    throw new Error('The CANVAS_ICS_URL link did not return a Canvas calendar ' +
      'feed (missing BEGIN:VCALENDAR). Re-copy the feed URL from Canvas > Calendar.');
  }
  return parseIcs_(body);
}

function getSecret_(key) {
  const v = PropertiesService.getScriptProperties().getProperty(key);
  if (!v) {
    throw new Error('Missing Script Property: ' + key +
      '. Add it under Project Settings > Script properties.');
  }
  return v;
}

/* ---------------- Google Tasks ---------------- */

function ensureLists_(specs) {
  const wanted = {};
  specs.forEach(function (s) { wanted[s.label] = true; });

  const byTitle = {};
  let pageToken;
  do {
    const res = Tasks.Tasklists.list({
      maxResults: 100,
      pageToken: pageToken,
    });
    (res.items || []).forEach(function (list) {
      byTitle[list.title] = list.id;
    });
    pageToken = res.nextPageToken;
  } while (pageToken);

  const lists = {};
  Object.keys(wanted).forEach(function (label) {
    const title = CONFIG.LIST_PREFIX + label;
    if (!byTitle[title]) {
      byTitle[title] = Tasks.Tasklists.insert({ title: title }).id;
      console.log('Created task list: ' + title);
    }
    lists[label] = byTitle[title];
  });
  return lists;
}

function allListIds_() {
  const ids = [];
  let pageToken;
  do {
    const res = Tasks.Tasklists.list({ maxResults: 100, pageToken: pageToken });
    (res.items || []).forEach(function (list) { ids.push(list.id); });
    pageToken = res.nextPageToken;
  } while (pageToken);
  return ids;
}

function readExistingTasks_() {
  const byUid = {};
  allListIds_().forEach(function (listId) {
    let pageToken;
    do {
      const res = Tasks.Tasks.list(listId, {
        maxResults: 100,
        showCompleted: true,
        showHidden: true,
        pageToken: pageToken,
      });
      (res.items || []).forEach(function (task) {
        const meta = parseMeta_(task.notes || '');
        if (!meta || !meta.uid) return; // not created by this sync
        byUid[meta.uid] = {
          listId: listId,
          taskId: task.id,
          hash: meta.hash || '',
          completed: task.status === 'completed',
          due: task.due ? new Date(task.due) : null,
        };
      });
      pageToken = res.nextPageToken;
    } while (pageToken);
  });
  return byUid;
}

function createTask_(listId, spec) {
  Tasks.Tasks.insert(taskResource_(spec), listId);
}

function updateTask_(rec, spec) {
  // Never touch completion state: a task the student finished stays
  // finished even if Canvas later edits the assignment.
  const resource = taskResource_(spec);
  Tasks.Tasks.patch(resource, rec.listId, rec.taskId);
}

function taskResource_(spec) {
  const dueDate = spec.allDay ? spec.start : spec.end;
  const lines = [];
  if (!spec.allDay) {
    lines.push('Due ' + Utilities.formatDate(
      dueDate, CONFIG.TIME_ZONE, 'EEE MMM d, h:mm a'));
  }
  if (spec.description) lines.push(spec.description);
  if (spec.link) lines.push(spec.link);
  // Tasks API due dates are date-only (RFC 3339, time ignored).
  // All-day events use literal YYYY-MM-DD from DTSTART so exclusive DTEND
  // and script timezone defaults never shift the due date by a day.
  const due = (spec.allDay && spec.dateStr)
    ? spec.dateStr + 'T00:00:00.000Z'
    : Utilities.formatDate(dueDate, CONFIG.TIME_ZONE, "yyyy-MM-dd'T'00:00:00.000'Z'");
  return {
    title: spec.title,
    notes: lines.join('\n') + META_MARKER +
      JSON.stringify({ uid: spec.uid, hash: spec.hash }),
    due: due,
  };
}

function parseMeta_(notes) {
  const i = notes.lastIndexOf(META_MARKER);
  if (i === -1) return null;
  try {
    return JSON.parse(notes.slice(i + META_MARKER.length).trim());
  } catch (e) {
    return null;
  }
}

/* ---------------- Optional calendar mirror ---------------- */

function reconcileCalendar_(specs, feedUids, started) {
  const cal = CalendarApp.getCalendarById(CONFIG.CALENDAR_ID);
  if (!cal) throw new Error('Calendar not found: ' + CONFIG.CALENDAR_ID);
  const props = PropertiesService.getScriptProperties();
  const state = readState_();
  const seen = {};
  specs.forEach(function (spec) {
    seen[spec.uid] = true;
    const prev = state[spec.uid];
    if (prev && prev.hash === spec.hash && prev.eventId) return;
    // Saved right away, so a run that dies midway can't create duplicates.
    writeState_(spec.uid, {
      eventId: upsertCalendarEvent_(cal, spec, prev),
      hash: spec.hash,
    });
  });
  Object.keys(state).forEach(function (uid) {
    if (seen[uid] || feedUids[uid]) return;
    try {
      const event = cal.getEventById(state[uid].eventId);
      // Past events stay on the calendar as history.
      if (event && event.getEndTime().getTime() >= started.getTime()) {
        event.deleteEvent();
      }
    } catch (e) { /* already gone */ }
    props.deleteProperty(STATE_PREFIX_ + uid);
  });
}

function upsertCalendarEvent_(cal, spec, prev) {
  let event = null;
  if (prev && prev.eventId) {
    try { event = cal.getEventById(prev.eventId); } catch (e) { event = null; }
  }
  const title = '[' + spec.label + '] ' + spec.title;
  const description = [spec.description, spec.link].filter(Boolean).join('\n');
  if (!event) {
    event = spec.allDay
      ? cal.createAllDayEvent(title, spec.start, { description: description })
      : cal.createEvent(title, spec.start, spec.end, { description: description });
  } else {
    event.setTitle(title);
    event.setDescription(description);
    if (spec.allDay) event.setAllDayDate(spec.start);
    else event.setTime(spec.start, spec.end);
  }
  event.removeAllReminders();
  if (!spec.allDay) event.addPopupReminder(CONFIG.REMINDER_MINUTES);
  return event.getId();
}

// One property per event: a single property is capped at about 9 KB.
function readState_() {
  const props = PropertiesService.getScriptProperties();
  const all = props.getProperties();
  const state = {};
  // Migrate the old single-blob format, if present.
  if (all.CALENDAR_STATE) {
    try {
      const old = JSON.parse(all.CALENDAR_STATE);
      Object.keys(old).forEach(function (uid) {
        writeState_(uid, old[uid]);
        state[uid] = old[uid];
      });
    } catch (e) { /* unreadable: start fresh */ }
    props.deleteProperty('CALENDAR_STATE');
  }
  Object.keys(all).forEach(function (key) {
    if (key.indexOf(STATE_PREFIX_) !== 0) return;
    try {
      state[key.slice(STATE_PREFIX_.length)] = JSON.parse(all[key]);
    } catch (e) { /* skip bad entry */ }
  });
  return state;
}

function writeState_(uid, entry) {
  PropertiesService.getScriptProperties()
    .setProperty(STATE_PREFIX_ + uid, JSON.stringify(entry));
}

/* ---------------- Failure notice / locking ---------------- */

function notifyFailure_(err) {
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('FAILURE_NOTIFIED')) return; // one email per outage
  props.setProperty('FAILURE_NOTIFIED', new Date().toISOString());
  MailApp.sendEmail(
    Session.getEffectiveUser().getEmail(),
    'Canvas Sync stopped working',
    'Your Canvas -> Google Tasks sync failed:\n\n' + err.message +
    '\n\nCommon fixes: re-copy your Canvas calendar link into the ' +
    'CANVAS_ICS_URL script property, or check that the Tasks API is ' +
    'still enabled under Services. The sync retries every hour and ' +
    'will email again only if it fails after recovering.');
}

function clearFailureNotice_() {
  PropertiesService.getScriptProperties().deleteProperty('FAILURE_NOTIFIED');
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

/* ---------------- iCalendar parsing ---------------- */

function parseIcs_(text) {
  const lines = text.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const events = [];
  let cur = null;
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    if (line === 'BEGIN:VEVENT') { cur = {}; continue; }
    if (line === 'END:VEVENT') {
      if (cur) events.push(cur);
      cur = null;
      continue;
    }
    if (!cur) continue;
    const split = splitProp_(line);
    if (!split) continue;
    const parts = split[0].split(';');
    const params = {};
    parts.slice(1).forEach(p => {
      const i = p.indexOf('=');
      if (i > 0) {
        params[p.slice(0, i).toUpperCase()] =
          p.slice(i + 1).replace(/^"|"$/g, '');
      }
    });
    cur[parts[0].toUpperCase()] = { value: split[1], params };
  }
  return events;
}

function splitProp_(line) {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ':' && !inQuotes) {
      return [line.slice(0, i), line.slice(i + 1)];
    }
  }
  return null;
}

function parseIcsDate_(prop) {
  if (!prop) return null;
  const v = prop.value.trim();
  if (prop.params.VALUE === 'DATE' || /^\d{8}$/.test(v)) {
    const dateStr = v.slice(0, 4) + '-' + v.slice(4, 6) + '-' + v.slice(6, 8);
    const date = typeof Utilities !== 'undefined'
      ? Utilities.parseDate(dateStr, CONFIG.TIME_ZONE, 'yyyy-MM-dd')
      : new Date(+v.slice(0, 4), +v.slice(4, 6) - 1, +v.slice(6, 8));
    return {
      date: date,
      allDay: true,
      dateStr: dateStr,
    };
  }
  const m = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!m) return null;
  if (m[7] === 'Z') {
    return {
      date: new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])),
      allDay: false,
    };
  }
  const tz = prop.params.TZID || Session.getScriptTimeZone();
  const d = Utilities.parseDate(
    `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}`,
    tz, 'yyyy-MM-dd HH:mm:ss');
  return { date: d, allDay: false };
}

function unescapeText_(v) {
  return v.replace(/\\([\\,;nN])/g, (_, c) =>
    (c === 'n' || c === 'N' ? '\n' : c));
}

function hash_(s) {
  return Utilities.base64Encode(
    Utilities.computeDigest(
      Utilities.DigestAlgorithm.MD5, s, Utilities.Charset.UTF_8));
}
