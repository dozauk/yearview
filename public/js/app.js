import { fetchCalendars, fetchEvents } from './api.js';
import { MONTHS, formatEventTime, formatPopoverDate, resolveColors, openEditPopup, openNewEventPopup } from './util.js';
import { renderTimeline } from './timeline.js';
import { renderGrid } from './grid.js';

// ── State ──────────────────────────────────────────────────────────────────
// The view shows a rolling window of 12 consecutive months. The window is
// defined by its top (earliest) month: (anchorYear, anchorMonth). The default
// anchor is January of the current year, so the initial view is the full
// current year (Jan–Dec). Scrolling/navigation shifts the anchor by months.
let anchorYear  = new Date().getFullYear();
let anchorMonth = 0; // 0 = January
const MONTH_MIN = 2000 * 12;        // earliest window start (Jan 2000)
const MONTH_MAX = 2100 * 12;        // latest window start (Jan 2100 → ends Dec 2100)

let view        = localStorage.getItem('yv-view') || 'timeline'; // 'timeline' | 'grid'
let align       = localStorage.getItem('yv-align') || 'weekday'; // 'weekday' | 'date'
let colorSource = localStorage.getItem('yv-color-source') || 'event'; // 'event' | 'calendar'
let showChip    = localStorage.getItem('yv-show-chip') !== 'false'; // default true
let timedStyle  = localStorage.getItem('yv-timed-style') || 'bar'; // 'bar' | 'text'
let fadePast    = localStorage.getItem('yv-fade-past') !== 'false'; // default true
let calendars   = [];   // [{id, summary, color, primary}]
let visibleIds  = new Set();
let sidebarOpen = localStorage.getItem('yv-sidebar') !== 'false';

// Events are fetched per calendar year and cached so scrolling through time
// only hits the network for years not seen yet.
const loadedYears = new Map(); // year → resolved events[]
const pending     = new Map(); // year → in-flight Promise<events[]>

// ── Window helpers ───────────────────────────────────────────────────────
// The 12 (year, month) pairs currently in view, top to bottom.
function windowMonths() {
  const out = [];
  const base = anchorYear * 12 + anchorMonth;
  for (let i = 0; i < 12; i++) {
    const t = base + i;
    out.push({ year: Math.floor(t / 12), month: t % 12 });
  }
  return out;
}

// Distinct calendar years spanned by the current window (1 or 2).
function windowYears() {
  return [...new Set(windowMonths().map(m => m.year))];
}

// Fetch (and cache) one calendar year's events.
function fetchYear(y) {
  if (loadedYears.has(y)) return Promise.resolve(loadedYears.get(y));
  if (pending.has(y)) return pending.get(y);
  const p = fetchEvents(y)
    .then(arr => { loadedYears.set(y, arr); pending.delete(y); return arr; })
    .catch(err => { pending.delete(y); throw err; });
  pending.set(y, p);
  return p;
}

// Merge (and dedupe) cached events across the years in the current window.
// A multi-day event straddling a year boundary is returned by both years'
// fetches, so dedupe by calendarId + event id.
function mergedEvents() {
  const seen = new Set();
  const out = [];
  for (const y of windowYears()) {
    const arr = loadedYears.get(y);
    if (!arr) continue;
    for (const e of arr) {
      const key = e.calendarId + '::' + e.id;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(e);
    }
  }
  return out;
}

// ── Elements ───────────────────────────────────────────────────────────────
const yearLabel      = document.getElementById('year-label');
const prevYearBtn    = document.getElementById('prev-year');
const nextYearBtn    = document.getElementById('next-year');
const viewTimelineBtn = document.getElementById('view-timeline');
const viewGridBtn    = document.getElementById('view-grid');
const alignToggle     = document.getElementById('align-toggle');
const alignWeekdayBtn = document.getElementById('align-weekday');
const alignDateBtn    = document.getElementById('align-date');
const colorFromEventBtn    = document.getElementById('color-from-event');
const colorFromCalendarBtn = document.getElementById('color-from-calendar');
const chipToggle      = document.getElementById('chip-toggle');
const timedBarBtn     = document.getElementById('timed-bar');
const timedTextBtn    = document.getElementById('timed-text');
const fadePastToggle  = document.getElementById('fade-past-toggle');
const refreshBtn      = document.getElementById('refresh-btn');
const sidebarToggle  = document.getElementById('sidebar-toggle');
const sidebar        = document.getElementById('sidebar');
const mainView       = document.getElementById('main-view');
const calendarList   = document.getElementById('calendar-list');
const selectAllBtn   = document.getElementById('select-all');
const deselectAllBtn = document.getElementById('deselect-all');
const loadingEl      = document.getElementById('loading');
const yearGrid       = document.getElementById('year-grid');
const popover        = document.getElementById('popover');
const popoverBackdrop = document.getElementById('popover-backdrop');
const popoverDate    = document.getElementById('popover-date');
const popoverEvents  = document.getElementById('popover-events');
const popoverClose   = document.getElementById('popover-close');

// ── Init ───────────────────────────────────────────────────────────────────
async function init() {
  applySidebarState();
  applyViewButtons();
  applySettings();
  updateRangeLabel();
  await loadData();
}

async function loadData() {
  loadingEl.hidden = false;
  yearGrid.hidden = true;
  try {
    calendars = await fetchCalendars();
    visibleIds = new Set(calendars.map(c => c.id));
    await Promise.all(windowYears().map(fetchYear));
    renderSidebar();
    render();
  } catch (e) {
    loadingEl.textContent = 'Failed to load events. Please refresh.';
    console.error(e);
  }
}

async function refreshData() {
  refreshBtn.classList.add('spinning');
  try {
    // Drop cached events so every visible year is refetched
    loadedYears.clear();
    pending.clear();
    const existingIds = new Set([...visibleIds]);
    calendars = await fetchCalendars();
    await Promise.all(windowYears().map(fetchYear));
    // Preserve visible calendars where possible; add any new ones as visible
    const allIds = new Set(calendars.map(c => c.id));
    visibleIds = new Set([...allIds].filter(id => existingIds.has(id) || !existingIds.size));
    // Show any brand-new calendars
    calendars.forEach(c => { if (!existingIds.has(c.id)) visibleIds.add(c.id); });
    renderSidebar();
    render();
  } catch (e) {
    console.error(e);
  } finally {
    refreshBtn.classList.remove('spinning');
  }
}

// Shift the 12-month window by a number of months (negative = back in time).
// Re-renders immediately from cache, then fetches any newly-visible years.
function shiftWindow(deltaMonths) {
  const base = anchorYear * 12 + anchorMonth;
  const next = Math.max(MONTH_MIN, Math.min(base + deltaMonths, MONTH_MAX));
  if (next === base) return; // already at a bound
  anchorYear  = Math.floor(next / 12);
  anchorMonth = next % 12;
  updateRangeLabel();
  render();             // instant, using whatever is already cached
  ensureWindowEvents(); // fill in any years we don't have yet, then re-render
}

// Fetch any years newly brought into view, then re-render.
async function ensureWindowEvents() {
  const missing = windowYears().filter(y => !loadedYears.has(y));
  if (!missing.length) return;
  try {
    await Promise.all(missing.map(fetchYear));
    render();
  } catch (e) {
    console.error(e);
  }
}

// Header label for the current window, e.g. "Jan–Dec 2026" or
// "Jun 2026 – May 2027" when it straddles a year boundary.
function updateRangeLabel() {
  const m = windowMonths();
  const a = m[0], b = m[m.length - 1];
  const ab = mo => MONTHS[mo].slice(0, 3);
  yearLabel.textContent = a.year === b.year
    ? `${ab(a.month)}–${ab(b.month)} ${a.year}`
    : `${ab(a.month)} ${a.year} – ${ab(b.month)} ${b.year}`;
}

// ── Render ─────────────────────────────────────────────────────────────────
function render() {
  loadingEl.hidden = true;
  yearGrid.hidden = false;
  alignToggle.style.display = view === 'timeline' ? '' : 'none';
  const colorOpts = { colorSource, showChip, timedStyle, fadePast };
  const months = windowMonths();
  const events = mergedEvents();
  if (view === 'timeline') {
    renderTimeline(yearGrid, months, events, visibleIds, openPopover, align, colorOpts);
  } else {
    renderGrid(yearGrid, months, events, visibleIds, openPopover, colorOpts);
  }
}

// ── Sidebar ────────────────────────────────────────────────────────────────
function renderSidebar() {
  calendarList.innerHTML = '';
  calendars.forEach(cal => {
    const li = document.createElement('li');
    li.dataset.id = cal.id;

    const box = document.createElement('div');
    box.className = 'cal-checkbox' + (visibleIds.has(cal.id) ? ' checked' : '');
    box.style.color = cal.color || '#4285f4';
    box.style.borderColor = cal.color || '#4285f4';
    if (visibleIds.has(cal.id)) box.style.background = cal.color || '#4285f4';

    const name = document.createElement('span');
    name.className = 'cal-name';
    name.textContent = cal.summary;
    name.title = cal.summary;

    li.appendChild(box);
    li.appendChild(name);
    li.addEventListener('click', () => toggleCalendar(cal.id));
    calendarList.appendChild(li);
  });
}

function toggleCalendar(id) {
  if (visibleIds.has(id)) visibleIds.delete(id);
  else visibleIds.add(id);
  updateCalendarItem(id);
  render();
}

function updateCalendarItem(id) {
  const cal = calendars.find(c => c.id === id);
  const li = calendarList.querySelector(`[data-id="${CSS.escape(id)}"]`);
  if (!li || !cal) return;
  const box = li.querySelector('.cal-checkbox');
  const on = visibleIds.has(id);
  box.className = 'cal-checkbox' + (on ? ' checked' : '');
  box.style.background = on ? (cal.color || '#4285f4') : '';
}

function applySettings() {
  colorFromEventBtn.classList.toggle('active', colorSource === 'event');
  colorFromCalendarBtn.classList.toggle('active', colorSource === 'calendar');
  chipToggle.checked = showChip;
  timedBarBtn.classList.toggle('active', timedStyle === 'bar');
  timedTextBtn.classList.toggle('active', timedStyle === 'text');
  fadePastToggle.checked = fadePast;
}

function applySidebarState() {
  sidebar.classList.toggle('collapsed', !sidebarOpen);
}

// ── Popover ────────────────────────────────────────────────────────────────
function openPopover(dateKey, dayEvents, anchor) {
  popoverDate.textContent = formatPopoverDate(dateKey);
  popoverEvents.innerHTML = '';

  // New event link always at the top
  const newLi = document.createElement('li');
  newLi.className = 'popover-new-event';
  const newLink = document.createElement('a');
  newLink.className = 'popover-event-link';
  newLink.href = '#';
  newLink.textContent = '+ New event';
  newLink.addEventListener('click', ev => { ev.preventDefault(); openNewEventPopup(dateKey); });
  newLi.appendChild(newLink);
  popoverEvents.appendChild(newLi);

  // Filter to visible calendars
  const visible = dayEvents.filter(e => visibleIds.has(e.calendarId));

  visible.forEach(e => {
    const cal = calendars.find(c => c.id === e.calendarId);
    const li = document.createElement('li');
    li.className = 'popover-event';

    const dot = document.createElement('div');
    dot.className = 'popover-dot';
    dot.style.background = resolveColors(e, colorSource).primary;

    const info = document.createElement('div');
    info.className = 'popover-event-info';

    const titleEl = document.createElement('div');
    titleEl.className = 'popover-event-title';
    titleEl.textContent = e.title;

    const timeEl = document.createElement('div');
    timeEl.className = 'popover-event-time';
    timeEl.textContent = formatEventTime(e);

    const calEl = document.createElement('div');
    calEl.className = 'popover-event-cal';
    calEl.textContent = cal?.summary || '';

    info.appendChild(titleEl);
    info.appendChild(timeEl);
    info.appendChild(calEl);
    if (e.editLink) {
      const linkEl = document.createElement('a');
      linkEl.className = 'popover-event-link';
      linkEl.href = e.editLink;
      linkEl.textContent = 'Edit in Google Calendar →';
      linkEl.addEventListener('click', ev => {
        ev.preventDefault();
        openEditPopup(e.editLink);
      });
      info.appendChild(linkEl);
    }
    li.appendChild(dot);
    li.appendChild(info);
    popoverEvents.appendChild(li);
  });

  // Position near the anchor element, clamped to viewport
  popover.style.transform = '';
  popover.hidden = false;
  popoverBackdrop.hidden = false;

  const PW = popover.offsetWidth  || 280;
  const PH = popover.offsetHeight || 200;
  const MARGIN = 8;
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  let top, left;
  if (anchor) {
    const r = anchor.getBoundingClientRect();
    // Try below the anchor first, fall back to above
    top  = r.bottom + MARGIN + PH > vh ? r.top - PH - MARGIN : r.bottom + MARGIN;
    left = r.left;
  } else {
    top  = (vh - PH) / 2;
    left = (vw - PW) / 2;
  }
  // Clamp to viewport
  left = Math.max(MARGIN, Math.min(left, vw - PW - MARGIN));
  top  = Math.max(MARGIN, Math.min(top,  vh - PH - MARGIN));
  popover.style.top  = `${top}px`;
  popover.style.left = `${left}px`;
}

function closePopover() {
  popover.hidden = true;
  popoverBackdrop.hidden = true;
}

// ── Event listeners ────────────────────────────────────────────────────────
// Header arrows jump a full year (12 months) at a time, keeping alignment.
prevYearBtn.addEventListener('click', () => shiftWindow(-12));
nextYearBtn.addEventListener('click', () => shiftWindow(12));

// ── Scroll through time ──────────────────────────────────────────────────
// The window always holds 12 months, so there is usually nothing to scroll
// within the portal. A wheel gesture past the top/bottom edge shifts the
// window one month at a time (back when scrolling up, forward when down).
let wheelAccum = 0;
let lastShiftAt = 0;
const WHEEL_THRESHOLD = 80; // accumulated deltaY before a shift fires
const SHIFT_COOLDOWN  = 250; // ms between shifts, so one flick moves one month

mainView.addEventListener('wheel', e => {
  const goingUp   = e.deltaY < 0;
  const goingDown = e.deltaY > 0;
  const atTop     = mainView.scrollTop <= 0;
  const atBottom  = mainView.scrollTop + mainView.clientHeight >= mainView.scrollHeight - 1;

  // Only take over once native scrolling has reached the relevant edge.
  if (!((goingUp && atTop) || (goingDown && atBottom))) {
    wheelAccum = 0;
    return;
  }
  e.preventDefault();

  const now = Date.now();
  if (now - lastShiftAt < SHIFT_COOLDOWN) return;

  wheelAccum += e.deltaY;
  if (wheelAccum <= -WHEEL_THRESHOLD) {
    shiftWindow(-1);
    wheelAccum = 0;
    lastShiftAt = now;
  } else if (wheelAccum >= WHEEL_THRESHOLD) {
    shiftWindow(1);
    wheelAccum = 0;
    lastShiftAt = now;
  }
}, { passive: false });

// Keyboard: PageUp/PageDown shift by a month, Shift+ them by a year.
document.addEventListener('keydown', e => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName);
  if (typing) return;
  if (e.key === 'PageUp')        { e.preventDefault(); shiftWindow(e.shiftKey ? -12 : -1); }
  else if (e.key === 'PageDown') { e.preventDefault(); shiftWindow(e.shiftKey ?  12 :  1); }
});

viewTimelineBtn.addEventListener('click', () => {
  view = 'timeline';
  localStorage.setItem('yv-view', view);
  applyViewButtons();
  render();
});

viewGridBtn.addEventListener('click', () => {
  view = 'grid';
  localStorage.setItem('yv-view', view);
  applyViewButtons();
  render();
});

function applyViewButtons() {
  viewTimelineBtn.classList.toggle('active', view === 'timeline');
  viewGridBtn.classList.toggle('active', view === 'grid');
  alignWeekdayBtn.classList.toggle('active', align === 'weekday');
  alignDateBtn.classList.toggle('active', align === 'date');
  alignToggle.style.display = view === 'timeline' ? '' : 'none';
}

alignWeekdayBtn.addEventListener('click', () => {
  align = 'weekday';
  localStorage.setItem('yv-align', align);
  applyViewButtons();
  render();
});

alignDateBtn.addEventListener('click', () => {
  align = 'date';
  localStorage.setItem('yv-align', align);
  applyViewButtons();
  render();
});

refreshBtn.addEventListener('click', refreshData);

sidebarToggle.addEventListener('click', () => {
  sidebarOpen = !sidebarOpen;
  localStorage.setItem('yv-sidebar', sidebarOpen);
  applySidebarState();
});

selectAllBtn.addEventListener('click', () => {
  visibleIds = new Set(calendars.map(c => c.id));
  renderSidebar();
  render();
});

deselectAllBtn.addEventListener('click', () => {
  visibleIds = new Set();
  renderSidebar();
  render();
});

colorFromEventBtn.addEventListener('click', () => {
  colorSource = 'event';
  localStorage.setItem('yv-color-source', colorSource);
  applySettings();
  render();
});

colorFromCalendarBtn.addEventListener('click', () => {
  colorSource = 'calendar';
  localStorage.setItem('yv-color-source', colorSource);
  applySettings();
  render();
});

chipToggle.addEventListener('change', () => {
  showChip = chipToggle.checked;
  localStorage.setItem('yv-show-chip', showChip);
  render();
});

fadePastToggle.addEventListener('change', () => {
  fadePast = fadePastToggle.checked;
  localStorage.setItem('yv-fade-past', fadePast);
  render();
});

timedBarBtn.addEventListener('click', () => {
  timedStyle = 'bar';
  localStorage.setItem('yv-timed-style', timedStyle);
  applySettings();
  render();
});

timedTextBtn.addEventListener('click', () => {
  timedStyle = 'text';
  localStorage.setItem('yv-timed-style', timedStyle);
  applySettings();
  render();
});

popoverClose.addEventListener('click', closePopover);
popoverBackdrop.addEventListener('click', closePopover);
document.addEventListener('keydown', e => { if (e.key === 'Escape') closePopover(); });

// ── Version footer ─────────────────────────────────────────────────────────
async function loadVersion() {
  try {
    const { sha, built } = await fetch('/api/version').then(r => r.json());
    const short = sha === 'dev' ? 'dev' : sha.slice(0, 7);
    const date = built === 'local' ? 'local' : new Date(built).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    document.getElementById('version-label').textContent = `v${short} · ${date}`;
  } catch { /* non-critical */ }
}

// ── Go ─────────────────────────────────────────────────────────────────────
init();
loadVersion();
