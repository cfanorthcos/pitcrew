import {
  fetchActiveDrivers,
  fetchRecentDriverIds,
  fetchVehiclesWithAvailability,
  reportVehicleIssue,
  fetchOpenVehicleIssues,
  createDriver,
  checkoutVehicle,
  fetchChecklistItems,
  returnVehicle,
  fetchClosingItems,
  fetchClosingChecks,
  setClosingItemChecked,
  fetchSlowTasks,
  completeSlowTask,
  fetchSlowTaskCompletionCounts,
  fetchOpenSessions,
} from './supabase.js';
import { CLOSING_DAY_STARTS_AT_HOUR } from './config.js';
import {
  escapeHtml,
  safeHex,
  inkOn,
  scheduleLabel,
  closingDate,
  formatCloseDate,
  formatTime,
  isTaskDue,
  taskStatus,
  sortSlowTasks,
  priorityLabel,
  formatRelativeTime,
  formatClockTime,
  untilLabel,
  startOfTodayIso,
  isShiftOverdue,
  showError,
  showSuccess,
  initOfflineBanner,
  openModal,
  closeModal,
  isModalOpen,
  startTicker,
  refreshTickers,
} from './ui.js';
import { field, textArea, select, modalActions } from './render.js';
import {
  pill,
  iconTile,
  avatar,
  listRow,
  chevron,
  checkRow,
  checkColumns,
  groupHead,
  groupFoot,
  emptyState,
  button,
} from './kiosk-render.js';
import { icon } from './icons.js';
import { searchDrivers, orderByRecent, findExactDriver, findConfusableDriver } from './match.js';
import { createVersionWatcher } from './version-watch.js';
import { isFeedbackEnabled, openFeedbackModal } from './feedback.js';
import { initUpdates } from './updates.js';

const BOARD_REFRESH_MS = 20000;

// A wall-mounted screen at a work station has two jobs: it is an ambient fleet
// display, and it is a task device. Without this the second job destroys the
// first — somebody ticks a closing item, walks away, and the wall shows the
// checklist until the next person thinks to tap back. Everything returns to the board.
const IDLE_RETURN_MS = 45000;

// Poll for a deploy. Five minutes is far more often than this app ships, and a
// HEAD request every five minutes is nothing next to the board's own 20s refresh.
const VERSION_CHECK_MS = 300000;

const RECENT_LIMIT = 8;

// What a driver reporting a car usually has to say; "Other" plus the notes box
// catches the rest. Reporting never changes vehicles.status — that call is the operator's,
// and it happens on the admin Vehicles screen once somebody has read the report.
const VEHICLE_ISSUE_OPTIONS = [
  'Warning light on',
  'Damage',
  'Tire or brakes',
  'Low fuel',
  'Needs cleaning',
  'Other',
];

const state = {
  view: 'vehicles',
  vehicles: [],
  drivers: [],
  recentIds: [],
  vehicle: null, // the vehicle being checked out or returned
  identityMode: 'list', // 'list' | 'confirm'
  typedName: '',
  confusable: null,
  checklistItems: [],
  checked: new Set(),
  closingDate: null, // the business date the closing list on screen belongs to
  closingItems: [],
  closingChecks: new Map(), // item id -> checked_at, ticked items only
  closingPending: new Set(), // item ids with a save in flight
};

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// views
// ---------------------------------------------------------------------------
const VIEWS = {
  vehicles: { title: 'Vehicles', tab: 'vehicles', chrome: 'brand', load: loadVehicles },
  closing: { title: 'Closing', tab: 'closing', chrome: 'brand', load: loadClosing },
  slowtasks: { title: 'Slow Tasks', tab: 'slowtasks', chrome: 'brand', load: loadSlowTasks },
  drivers: { title: 'Drivers', tab: 'drivers', chrome: 'brand', load: loadDrivers },
  identity: { title: "Who's driving?", chrome: 'flow', load: loadIdentity },
  return: { title: 'Before you sign out', chrome: 'flow', load: loadReturn },
};

function setChrome(view) {
  const isFlow = view.chrome === 'flow';
  $('nav-brand').classList.toggle('hidden', isFlow);
  $('nav-clock').classList.toggle('hidden', isFlow);
  $('nav-end').classList.toggle('hidden', isFlow);
  $('nav-back').classList.toggle('hidden', !isFlow);
  $('nav-context').classList.toggle('hidden', !isFlow);
  $('tab-bar').classList.toggle('hidden', isFlow);
  if (!isFlow) $('nav-cancel').classList.add('hidden');

  if (isFlow && state.vehicle) {
    $('nav-swatch').style.background = safeHex(state.vehicle.color_hex);
    $('nav-context-name').textContent = state.vehicle.name;
  }
}

async function switchView(key) {
  const view = VIEWS[key];
  state.view = key;

  document.querySelectorAll('.k-panel').forEach((el) => el.classList.remove('active'));
  $(`panel-${key}`).classList.add('active');

  $('k-title').textContent = view.title;
  $('k-trailing').innerHTML = '';
  setChrome(view);

  document.querySelectorAll('#tab-bar .k-tab').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.tab === view.tab));
  });

  $('k-main').scrollTop = 0;
  await view.load();
}

// The flow screens are modal in spirit: leaving either one abandons a checkout
// or a return, so both exits clear the transient state rather than leaving a
// half-chosen vehicle behind for whoever walks up next.
function leaveFlow() {
  state.vehicle = null;
  state.identityMode = 'list';
  state.typedName = '';
  state.confusable = null;
  state.checked = new Set();
  $('driver-search').value = '';
  $('driver-search-clear').classList.add('hidden');
  switchView('vehicles');
}

$('tab-bar').addEventListener('click', (event) => {
  const btn = event.target.closest('[data-tab]');
  if (btn) switchView(btn.dataset.tab);
});
$('nav-back').addEventListener('click', leaveFlow);
$('nav-cancel').addEventListener('click', leaveFlow);

// ---------------------------------------------------------------------------
// tab badges
// ---------------------------------------------------------------------------
function setTabCount(tab, count) {
  const chip = document.querySelector(`.k-tab-badge[data-count="${tab}"]`);
  if (!chip) return;
  chip.textContent = String(count);
  chip.classList.toggle('hidden', count === 0);
}

async function refreshTabCounts() {
  // The counts read is what tells a times_per_day task how many runs are left
  // in the day. Best-effort: a badge that over-counts by showing a task as
  // still due is the safe way to be wrong.
  const today = closingDate();
  const [closingItems, closingChecks, tasks, doneToday] = await Promise.all([
    fetchClosingItems().catch(() => null),
    fetchClosingChecks(today).catch(() => null),
    fetchSlowTasks().catch(() => null),
    fetchSlowTaskCompletionCounts(startOfTodayIso()).catch(() => new Map()),
  ]);
  if (closingItems && closingChecks) {
    setTabCount('closing', closingBadgeCount(closingItems, tickedMap(closingChecks)));
  }
  if (tasks) {
    setTabCount(
      'slowtasks',
      tasks.filter((t) => isTaskDue(t, { doneToday: doneToday.get(t.id) || 0 })).length,
    );
  }
}

// ---------------------------------------------------------------------------
// vehicles
// ---------------------------------------------------------------------------
function vehicleState(vehicle) {
  if (vehicle.activeSession) {
    return isShiftOverdue(vehicle.activeSession.start_time) ? 'overdue' : 'inuse';
  }
  if (vehicle.status === 'out_of_service') return 'out';
  return 'free';
}

function vehicleTile(vehicle, openIssues = 0) {
  const kind = vehicleState(vehicle);
  const session = vehicle.activeSession;
  const paint = kind === 'out' ? '#c7c7cc' : safeHex(vehicle.color_hex);
  const glyph = iconTile(icon.car(32, inkOn(paint)), { background: paint });

  const status = {
    free: pill('Available', 'good'),
    inuse: pill('In use', 'info'),
    overdue: pill('Overdue', 'warn', icon.warning(15)),
    out: pill('Out of service', 'muted'),
  }[kind];

  const person = session
    ? `<div class="card-person">${escapeHtml(session.drivers?.name ?? 'Unknown driver')}</div>
       <div class="card-timer${kind === 'overdue' ? ' is-overdue' : ''}">
         <b data-since="${escapeHtml(session.start_time)}">—</b>${
           kind === 'overdue' ? ', no sign-out' : ' on shift'
         }
       </div>`
    : '';

  const action = {
    free: `<span class="btn btn-go">Take this one</span>`,
    inuse: `<span class="btn btn-tint">Return</span>`,
    overdue: `<span class="btn btn-tint">Return</span>`,
    out: `<div class="card-meta">Not available to take.</div>`,
  }[kind];

  // Without it a driver
  // flags a warning light and the tile keeps reading "Available" to the next
  // person who walks up, until an admin happens to open the dashboard.
  const flag = openIssues
    ? `<div class="flag">${icon.warning(20)}${escapeHtml(
        `${openIssues} open issue${openIssues === 1 ? '' : 's'}`,
      )}</div>`
    : '';

  const body = `
    ${glyph}
    <div class="card-title${kind === 'out' ? ' is-dim' : ''}">${escapeHtml(vehicle.name)}</div>
    ${status}
    ${flag}
    <div class="card-spacer"></div>
    ${person}
    ${action}
  `;

  // The whole tile is the target, not a button inside it — a wall kiosk gets
  // tapped with the side of a thumb. Out-of-service tiles are a plain div so
  // they are not focusable and cannot be activated at all.
  if (kind === 'out') return `<div class="card is-muted">${body}</div>`;
  return `<button type="button" class="card" data-vehicle-id="${escapeHtml(vehicle.id)}">${body}</button>`;
}

async function loadVehicles({ spinner = true } = {}) {
  const board = $('vehicle-board');
  if (spinner && board.children.length === 0) board.innerHTML = emptyState('Loading…');
  try {
    // Best-effort on the issues: a project that hasn't run the
    // vehicle_maintenance migration yet still gets a working board.
    const [vehicles, openIssues] = await Promise.all([
      fetchVehiclesWithAvailability(),
      fetchOpenVehicleIssues().catch(() => []),
    ]);
    state.vehicles = vehicles;

    const issueByVehicle = new Map();
    openIssues.forEach((i) => issueByVehicle.set(i.vehicle_id, (issueByVehicle.get(i.vehicle_id) || 0) + 1));

    const out = vehicles.filter((v) => v.activeSession).length;
    const free = vehicles.filter((v) => !v.activeSession && v.status !== 'out_of_service').length;
    if (state.view === 'vehicles') {
      $('k-trailing').innerHTML = `
        <span class="k-stat"><span class="k-dot" style="background:var(--tint)"></span><b>${out}</b> out</span>
        <span class="k-stat"><span class="k-dot" style="background:var(--green)"></span><b>${free}</b> free</span>
      `;
    }

    board.innerHTML = vehicles.length
      ? vehicles.map((v) => vehicleTile(v, issueByVehicle.get(v.id) || 0)).join('')
      : emptyState('No vehicles configured.');
    refreshTickers();
  } catch {
    showError('Could not load vehicles. Check your connection.');
    // Keep tiles from an earlier successful load (a blip shouldn't blank the
    // board), but always replace the "Loading…" placeholder: it is a child too,
    // and checking for no children at all left it on screen forever, so an
    // outage looked like a board that never finished loading.
    if (!board.querySelector('.card')) board.innerHTML = emptyState('Could not load vehicles.');
  }
}

$('vehicle-board').addEventListener('click', (event) => {
  const tile = event.target.closest('[data-vehicle-id]');
  if (!tile) return;
  const vehicle = state.vehicles.find((v) => v.id === tile.dataset.vehicleId);
  if (!vehicle) return;
  state.vehicle = vehicle;
  switchView(vehicle.activeSession ? 'return' : 'identity');
});

$('report-vehicle-btn').addEventListener('click', () => openVehicleIssueModal());

initUpdates($('nav-updates'));

if (isFeedbackEnabled()) {
  $('nav-feedback').classList.remove('hidden');
  $('nav-feedback').addEventListener('click', () => openFeedbackModal({ source: 'kiosk' }));
}

// Every active vehicle is offered, including the ones already out of service and
// the ones somebody is driving right now — those are the two that most need a
// second report, and neither tile on the board is tappable to get here.
function openVehicleIssueModal() {
  if (state.vehicles.length === 0) {
    showError('No vehicles to report on yet.');
    return;
  }

  let selected = null;
  const sheet = openModal('Report a vehicle issue', `
    <h2>Report Vehicle Issue</h2>
    ${field(
      'Which vehicle?',
      'vehicle-issue-select',
      select({
        id: 'vehicle-issue-select',
        placeholder: 'Choose a vehicle',
        options: state.vehicles.map((v) => ({ value: v.id, label: v.name })),
      }),
    )}
    <div>
      <span class="field-label">What&rsquo;s wrong?</span>
      <div class="option-list" role="group" aria-label="What is wrong">
        ${VEHICLE_ISSUE_OPTIONS.map(
          (opt) =>
            `<button type="button" class="option-btn" data-issue="${escapeHtml(opt)}">${escapeHtml(opt)}</button>`,
        ).join('')}
      </div>
    </div>
    ${field(
      'Notes',
      'vehicle-issue-notes',
      textArea({
        id: 'vehicle-issue-notes',
        placeholder: 'Optional — what happened, and anything the next driver needs to know.',
      }),
    )}
    ${modalActions('Submit', 'vehicle-issue-submit-btn', { disabled: true })}
  `);

  const vehicleSelect = sheet.querySelector('#vehicle-issue-select');
  const submit = sheet.querySelector('#vehicle-issue-submit-btn');

  // Both halves are required, so the button stays off until both are answered
  // rather than failing on submit with nothing said about which half is missing.
  const syncSubmit = () => {
    submit.disabled = !vehicleSelect.value || !selected;
  };

  vehicleSelect.addEventListener('change', syncSubmit);
  sheet.querySelectorAll('.option-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      sheet.querySelectorAll('.option-btn').forEach((b) => b.classList.remove('selected'));
      btn.classList.add('selected');
      selected = btn.dataset.issue;
      syncSubmit();
    });
  });

  submit.addEventListener('click', async () => {
    submit.disabled = true;
    submit.textContent = 'Saving…';
    try {
      await reportVehicleIssue(
        vehicleSelect.value,
        selected,
        sheet.querySelector('#vehicle-issue-notes').value.trim(),
      );
      closeModal();
      showSuccess('Issue reported. Thanks for flagging it.');
      await loadVehicles({ spinner: false });
    } catch (err) {
      showError(err.message || 'Could not submit this issue. Try again.');
      submit.disabled = false;
      submit.textContent = 'Submit';
    }
  });
}

// ---------------------------------------------------------------------------
// who's driving
// ---------------------------------------------------------------------------
async function loadIdentity() {
  const results = $('identity-results');
  $('nav-cancel').classList.remove('hidden');
  state.identityMode = 'list';
  results.innerHTML = emptyState('Loading…');

  try {
    const [drivers, recentIds] = await Promise.all([
      fetchActiveDrivers(),
      fetchRecentDriverIds().catch(() => []),
    ]);
    state.drivers = drivers;
    state.recentIds = recentIds;
    renderIdentity();
    $('driver-search').focus();
  } catch {
    showError('Could not load drivers. Check your connection.');
    results.innerHTML = emptyState('Could not load drivers.');
  }
}

function driverRow(driver) {
  return listRow({
    leadingHtml: avatar(driver.name),
    title: driver.name,
    trailingHtml: chevron(),
    data: { 'data-driver-id': driver.id },
  });
}

function renderIdentity() {
  const results = $('identity-results');
  if (state.identityMode === 'confirm') return renderConfusableConfirm();

  const query = state.typedName.trim();

  if (!query) {
    const ordered = orderByRecent(state.drivers, state.recentIds).slice(0, RECENT_LIMIT);
    results.innerHTML = `
      ${groupHead(state.recentIds.length ? 'Recent drivers' : 'Drivers')}
      <div class="group is-inset">
        ${ordered.map(driverRow).join('')}
        ${listRow({
          leadingHtml: `<span class="avatar is-tint">${icon.plus(26)}</span>`,
          title: "I'm not on this list",
          trailingHtml: chevron(),
          data: { 'data-add-new': 'true' },
        })}
      </div>
      ${groupFoot(
        state.recentIds.length
          ? 'Sorted by who drove most recently. Start typing to search everyone.'
          : 'Start typing to search.',
      )}
    `;
    return;
  }

  const matches = searchDrivers(state.drivers, query);
  results.innerHTML = `
    ${groupHead(matches.length ? 'Matches' : 'No match')}
    <div class="group is-inset">
      ${matches.map(driverRow).join('')}
      ${listRow({
        leadingHtml: `<span class="avatar is-tint">${icon.plus(26)}</span>`,
        title: `Add ${query} as a new driver`,
        sub: 'Creates a new driver and starts your shift.',
        trailingHtml: chevron(),
        data: { 'data-add-new': 'true' },
      })}
    </div>
  `;
}

// The churn insurance. drivers_name_unique already stops "mike smith" joining
// "Mike Smith"; nothing in the database stops "Mike Smith" becoming a second
// record beside "Michael Smith", and that is the one that actually happens.
function renderConfusableConfirm() {
  const match = state.confusable;
  $('identity-results').innerHTML = `
    ${groupHead('Did you mean')}
    <div class="group">
      ${listRow({
        leadingHtml: avatar(match.name, 'go'),
        title: match.name,
        sub: match.employee_number ? `Employee ${match.employee_number}` : 'Already on the roster',
        trailingHtml: `<span class="btn btn-go btn-auto">${icon.check(24, '#fff')}That's me</span>`,
        strong: true,
        data: { 'data-existing-id': match.id },
      })}
    </div>
    ${groupFoot(
      'Someone already on the roster has a very similar name. Starting a second record splits your shift history and your incident count across both.',
    )}
    <div class="stack-gap">
      ${groupHead('Or')}
      <div class="group">
        ${listRow({
          leadingHtml: `<span class="avatar is-tint">${icon.plus(26)}</span>`,
          title: `No — I'm new. Add me as ${state.typedName.trim()}.`,
          sub: 'Creates a new driver and starts your shift.',
          trailingHtml: chevron(),
          data: { 'data-create-anyway': 'true' },
        })}
      </div>
    </div>
  `;
}

const searchInput = $('driver-search');
searchInput.addEventListener('input', () => {
  state.typedName = searchInput.value;
  state.identityMode = 'list';
  $('driver-search-clear').classList.toggle('hidden', searchInput.value.length === 0);
  renderIdentity();
});
$('driver-search-clear').addEventListener('click', () => {
  searchInput.value = '';
  state.typedName = '';
  state.identityMode = 'list';
  $('driver-search-clear').classList.add('hidden');
  renderIdentity();
  searchInput.focus();
});

$('identity-results').addEventListener('click', async (event) => {
  const row = event.target.closest('button');
  if (!row) return;

  if (row.dataset.driverId) {
    const driver = state.drivers.find((d) => d.id === row.dataset.driverId);
    if (driver) await startShift(driver, row);
    return;
  }
  if (row.dataset.existingId) {
    const driver = state.confusable;
    await startShift(driver, row);
    return;
  }
  if (row.dataset.createAnyway) {
    await createAndStart(state.typedName.trim(), row);
    return;
  }
  if (row.dataset.addNew) {
    const typed = state.typedName.trim();
    if (!typed) {
      searchInput.focus();
      return;
    }
    await addDriverFlow(typed, row);
  }
});

// Exact match wins outright — that is the same person, not a question. Only a
// near-miss becomes a confirmation screen.
async function addDriverFlow(typed, row) {
  const exact = findExactDriver(typed, state.drivers);
  if (exact) {
    await startShift(exact, row);
    return;
  }
  const confusable = findConfusableDriver(typed, state.drivers);
  if (confusable) {
    state.confusable = confusable;
    state.identityMode = 'confirm';
    renderIdentity();
    return;
  }
  await createAndStart(typed, row);
}

function busy(row, label) {
  if (!row) return;
  row.disabled = true;
  const title = row.querySelector('.row-title');
  if (title) title.textContent = label;
}

async function createAndStart(name, row) {
  busy(row, 'Adding…');
  try {
    const driver = await createDriver(name);
    await startShift(driver, null);
  } catch (err) {
    showError(err.message || 'Could not add this driver. Try again.');
    renderIdentity();
  }
}

async function startShift(driver, row) {
  busy(row, 'Starting…');
  try {
    await checkoutVehicle(driver.id, state.vehicle.id);
    const name = driver.name;
    leaveFlow();
    showSuccess(`You're checked in, ${name}. Have a great shift!`);
  } catch (err) {
    showError(err.message || 'Could not check out this vehicle. Try again.');
    // A lost race means the board is stale — get it honest again and bail out
    // of the flow rather than leaving the driver on a dead checkout screen.
    leaveFlow();
  }
}

// ---------------------------------------------------------------------------
// return
// ---------------------------------------------------------------------------
async function loadReturn() {
  const container = $('return-checklist');
  const notes = $('return-notes');
  const submit = $('submit-return-btn');

  $('nav-cancel').classList.add('hidden');
  notes.value = '';
  state.checked = new Set();
  container.innerHTML = emptyState('Loading…');
  setReturnButton(0, 0);

  const session = state.vehicle?.activeSession;
  $('k-trailing').innerHTML = session
    ? `<span>${escapeHtml(session.drivers?.name ?? 'Unknown driver')} · <b class="tabular" data-since="${escapeHtml(
        session.start_time,
      )}">—</b></span>`
    : '';
  refreshTickers();

  try {
    const items = await fetchChecklistItems();
    state.checklistItems = items;

    // Admin can retire every item. With no branch here the list renders empty,
    // no change event ever fires, the button stays disabled forever and the
    // vehicle can never be handed back.
    if (items.length === 0) {
      container.innerHTML = emptyState('No checklist items — you can sign out directly.');
      setReturnButton(0, 0);
      return;
    }
    container.innerHTML = items.map((item) => checkRow({ id: item.id, label: item.label })).join('');
    setReturnButton(0, items.length);
  } catch {
    showError('Could not load the return checklist. Check your connection.');
    container.innerHTML = emptyState('Could not load the checklist.');
  }
}

// A disabled button that will not say why is the worst control on the screen.
// This one always states what is missing.
function setReturnButton(done, total) {
  const btn = $('submit-return-btn');
  const ready = done === total;
  const remaining = total - done;
  btn.disabled = !ready;
  btn.className = `btn ${ready ? 'btn-go' : 'btn-quiet'}`;
  btn.textContent = ready ? 'Complete & Sign Out' : `${remaining} item${remaining === 1 ? '' : 's'} left`;
}

$('return-checklist').addEventListener('click', (event) => {
  const row = event.target.closest('.check');
  if (!row) return;
  const id = row.dataset.itemId;
  const nowChecked = row.getAttribute('aria-checked') !== 'true';
  row.setAttribute('aria-checked', String(nowChecked));
  if (nowChecked) state.checked.add(id);
  else state.checked.delete(id);
  setReturnButton(state.checked.size, state.checklistItems.length);
});

$('submit-return-btn').addEventListener('click', async () => {
  const btn = $('submit-return-btn');
  const session = state.vehicle?.activeSession;
  if (!session) return;
  btn.disabled = true;
  btn.textContent = 'Saving…';
  try {
    await returnVehicle(session.id, [...state.checked], $('return-notes').value.trim());
    leaveFlow();
    showSuccess('Vehicle returned. Thanks for keeping PitCrew running smoothly.');
  } catch (err) {
    showError(err.message || 'Could not submit the return. Try again.');
    setReturnButton(state.checked.size, state.checklistItems.length);
  }
});

// ---------------------------------------------------------------------------
// closing checklist
//
// Every tap saves on its own rather than at a final "submit", so the close can
// be split between whoever is still in the building, and the idle timer sending
// the screen back to the board mid-list loses nothing.
// ---------------------------------------------------------------------------
function tickedMap(checks) {
  return new Map(checks.filter((c) => c.checked).map((c) => [c.item_id, c.checked_at]));
}

// Only counts once somebody has started the close. A badge reading 9 from
// breakfast onward is a badge everybody learns to ignore by lunch; one that
// appears at the first tick says "a close is under way and isn't finished".
function closingBadgeCount(items, ticked) {
  const done = items.filter((i) => ticked.has(i.id)).length;
  return done > 0 ? items.length - done : 0;
}

async function loadClosing() {
  const container = $('closing-list');
  container.innerHTML = emptyState('Loading…');
  try {
    const date = closingDate();
    const [items, checks] = await Promise.all([fetchClosingItems(), fetchClosingChecks(date)]);
    state.closingDate = date;
    state.closingItems = items;
    state.closingChecks = tickedMap(checks);
    state.closingPending = new Set();
    renderClosing();
  } catch {
    showError('Could not load the closing checklist. Check your connection.');
    container.innerHTML = emptyState('Could not load the closing checklist.');
  }
}

function renderClosing() {
  const container = $('closing-list');
  const items = state.closingItems;
  const done = items.filter((i) => state.closingChecks.has(i.id)).length;

  setTabCount('closing', closingBadgeCount(items, state.closingChecks));
  if (state.view === 'closing') {
    $('k-trailing').innerHTML =
      items.length && done === items.length
        ? '<span>All done</span>'
        : `<span><b class="tabular">${done}</b> of ${items.length} done</span>`;
  }

  if (items.length === 0) {
    container.innerHTML = emptyState('No closing items yet — add them in Admin → Closing Checklist.');
    return;
  }

  // The how-to column only appears once some item has instructions; until then
  // it would be an empty half of the screen.
  const twoColumn = items.some((i) => i.instructions);
  container.innerHTML = `
    ${groupHead(`Tonight · ${formatCloseDate(state.closingDate)}`)}
    <div class="group">
      ${twoColumn ? checkColumns('Task', 'How to do it') : ''}
      ${items
        .map((item) => {
          const at = state.closingChecks.get(item.id);
          return checkRow({
            id: item.id,
            label: item.label,
            checked: state.closingChecks.has(item.id),
            sub: at ? `Done ${formatTime(at)}` : null,
            detail: item.instructions,
            twoColumn,
          });
        })
        .join('')}
    </div>
    ${groupFoot(
      `Each tick saves as soon as it's tapped, so the close can be shared. The list starts fresh at ${formatClockTime(
        CLOSING_DAY_STARTS_AT_HOUR * 60,
      )}.`,
    )}
  `;
}

$('closing-list').addEventListener('click', async (event) => {
  const row = event.target.closest('.check');
  if (!row) return;
  const id = row.dataset.itemId;
  // Two quick taps on one row would race two upserts, and whichever landed
  // last would win regardless of which was tapped last.
  if (state.closingPending.has(id)) return;

  const nowChecked = !state.closingChecks.has(id);
  const date = state.closingDate;
  if (nowChecked) state.closingChecks.set(id, new Date().toISOString());
  else state.closingChecks.delete(id);
  state.closingPending.add(id);
  renderClosing();

  try {
    await setClosingItemChecked(id, date, nowChecked);
    state.closingPending.delete(id);
  } catch (err) {
    showError(err.message || "That tick didn't save. Try again.");
    // Reload rather than flipping back locally: the database is the only honest
    // answer to whether it saved.
    await loadClosing();
  }
});

// ---------------------------------------------------------------------------
// drivers
//
// Everyone on the roster in one place, for working down the list when somebody
// calls out. Names only: anything stored in PitCrew is readable with the
// publishable key, so phone numbers stay wherever the store already keeps them.
// Who's on shift right now is listed first, since they can't be the cover.
// ---------------------------------------------------------------------------
async function loadDrivers() {
  const container = $('driver-roster');
  container.innerHTML = emptyState('Loading…');
  try {
    const [drivers, sessions] = await Promise.all([fetchActiveDrivers(), fetchOpenSessions()]);
    const shiftByDriver = new Map(sessions.map((s) => [s.driver_id, s]));
    const onShift = drivers.filter((d) => shiftByDriver.has(d.id));
    const offShift = drivers.filter((d) => !shiftByDriver.has(d.id));

    $('k-trailing').innerHTML = `<span><b class="tabular">${drivers.length}</b> driver${
      drivers.length === 1 ? '' : 's'
    }</span>`;

    if (drivers.length === 0) {
      container.innerHTML = emptyState('No drivers yet — add them in Admin → Drivers.');
      return;
    }

    const row = (driver) => {
      const session = shiftByDriver.get(driver.id);
      return listRow({
        leadingHtml: avatar(driver.name, session ? 'go' : ''),
        title: driver.name,
        sub: session
          ? `${session.vehicles?.name ?? 'A vehicle'} · since ${formatTime(session.start_time)}`
          : null,
        trailingHtml: session ? pill('On shift', 'good') : '',
        tappable: false,
      });
    };

    const section = (title, list, gap) =>
      list.length
        ? `<div${gap ? ' class="stack-gap"' : ''}>
             ${groupHead(`${title} · ${list.length}`)}
             <div class="group is-inset">${list.map(row).join('')}</div>
           </div>`
        : '';

    container.innerHTML = `
      ${section('On shift now', onShift, false)}
      ${section(onShift.length ? 'Not on shift' : 'Everyone', offShift, onShift.length > 0)}
    `;
  } catch {
    showError('Could not load the driver list. Check your connection.');
    container.innerHTML = emptyState('Could not load the driver list.');
  }
}

// ---------------------------------------------------------------------------
// slow tasks
// ---------------------------------------------------------------------------
async function loadSlowTasks() {
  const container = $('slowtask-list');
  container.innerHTML = emptyState('Loading…');
  try {
    const [all, doneToday] = await Promise.all([
      fetchSlowTasks(),
      fetchSlowTaskCompletionCounts(startOfTodayIso()).catch(() => new Map()),
    ]);
    const statusOf = (task) => taskStatus(task, { doneToday: doneToday.get(task.id) || 0 });

    // Finished one-offs are dropped rather than listed as done: the kiosk is a
    // "what needs doing" board, and a completed one-time task needs nothing. It
    // stays visible in admin, where the record is the point.
    const tasks = sortSlowTasks(all.filter((t) => !statusOf(t).finished));
    const due = tasks.filter((t) => statusOf(t).due);
    const upcoming = tasks.filter((t) => !statusOf(t).due);

    setTabCount('slowtasks', due.length);
    $('k-trailing').innerHTML = due.length
      ? `<span><b class="tabular" style="color:var(--orange-ink)">${due.length}</b> due now</span>`
      : '<span>Nothing due</span>';

    if (tasks.length === 0) {
      container.innerHTML = emptyState('No slow tasks configured.');
      return;
    }

    container.innerHTML = `
      ${
        due.length
          ? `${groupHead('Due now')}<div class="stack">${due
              .map((t) => dueTaskCard(t, statusOf(t)))
              .join('')}</div>`
          : `${groupHead('Due now')}${emptyState('Nothing due right now. Nice work.')}`
      }
      ${
        upcoming.length
          ? `<div class="stack-gap">${groupHead('Coming up')}
             <div class="group is-inset">${upcomingByDate(upcoming, statusOf)
               .map((t) => upcomingRow(t, statusOf(t)))
               .join('')}</div>
             ${groupFoot('Shown so a spare ten minutes can be spent ahead of the due date rather than waiting for it.')}
             </div>`
          : ''
      }
    `;
  } catch {
    showError('Could not load tasks. Check your connection.');
    container.innerHTML = emptyState('Could not load tasks.');
  }
}

// Nothing for 'normal': a badge on every card is a badge on none of them, and
// the point of priority here is to break the tie when several are due at once —
// which the ordering already does. This just says why the order is what it is.
function priorityPill(task) {
  if (task.priority === 'high') return pill('High priority', 'info');
  if (task.priority === 'low') return pill('Low priority', 'muted');
  return '';
}

// Due tasks lead with priority; "Coming up" is a calendar, so it reads by date.
// A clock-based task has no next_due column, so the sort goes through the same
// status the cards use rather than the raw row.
function upcomingByDate(tasks, statusOf) {
  return [...tasks].sort(
    (a, b) => (statusOf(a).nextAt?.getTime() ?? Infinity) - (statusOf(b).nextAt?.getTime() ?? Infinity),
  );
}

// The second line of a task card. Every schedule answers "how often" the same
// way, then says the one extra thing that schedule makes somebody wonder: how
// many runs are left today, or which slot is the one going unanswered.
function taskMetaLine(task, status) {
  const cadence = scheduleLabel(task);
  if (status.schedule === 'times_per_day') {
    return `${cadence} · ${status.doneToday} of ${status.target} done today`;
  }
  if (status.schedule === 'times_of_day' && status.slotAt) {
    return `${cadence} · the ${formatClockTime(
      status.slotAt.getHours() * 60 + status.slotAt.getMinutes(),
    )} run`;
  }
  return `${cadence} · last done ${formatRelativeTime(task.last_completed)}`;
}

function dueTaskCard(task, status) {
  return `
    <div class="feature">
      ${iconTile(icon.clock(36), { background: 'var(--orange-soft)', color: 'var(--orange-ink)' })}
      <div class="feature-body">
        <div class="feature-head">
          <span class="feature-title">${escapeHtml(task.name)}</span>
          ${pill('Due', 'warn')}
          ${priorityPill(task)}
        </div>
        ${task.description ? `<span class="feature-desc">${escapeHtml(task.description)}</span>` : ''}
        <span class="feature-meta">${escapeHtml(taskMetaLine(task, status))}</span>
      </div>
      ${button('Complete', {
        variant: 'go',
        data: { 'data-complete-task': task.id },
        iconHtml: icon.check(25, '#fff'),
      })}
    </div>
  `;
}

function upcomingRow(task, status) {
  const prefix = task.priority && task.priority !== 'normal' ? `${priorityLabel(task.priority)} priority · ` : '';
  return listRow({
    leadingHtml: iconTile(icon.clock(26), { background: 'var(--fill)', color: 'var(--label-3)' }),
    title: task.name,
    sub: `${prefix}${taskMetaLine(task, status)}`,
    trailingHtml: `<span class="pill pill-muted" style="margin-top:0">${escapeHtml(
      untilLabel(status.nextAt) ?? '—',
    )}</span>`,
    data: { 'data-complete-task': task.id },
  });
}

$('slowtask-list').addEventListener('click', (event) => {
  const btn = event.target.closest('[data-complete-task]');
  if (!btn) return;
  openTaskCompleteModal(btn.dataset.completeTask);
});

// A checkbox list rather than a dropdown, because more than one person can have
// worked on a task and a <select> makes that a lie. Ordered by who drove most
// recently, so the people actually in the building are at the top of the list
// instead of whoever is first alphabetically.
async function openTaskCompleteModal(taskId) {
  let drivers = [];
  let recentIds = [];
  try {
    [drivers, recentIds] = await Promise.all([
      fetchActiveDrivers(),
      fetchRecentDriverIds().catch(() => []),
    ]);
  } catch {
    showError('Could not load drivers. Check your connection.');
    return;
  }

  const ordered = orderByRecent(drivers, recentIds);
  const chosen = new Set();

  const sheet = openModal('Complete task', `
    <h2>Complete Task</h2>
    <div>
      <span class="field-label">Who did it?</span>
      <div class="group is-scroll" id="task-driver-list">
        ${
          ordered.length
            ? ordered.map((d) => checkRow({ id: d.id, label: d.name })).join('')
            : emptyState('No drivers on the roster yet.')
        }
      </div>
      <span class="group-foot">Tap everyone who worked on it — more than one is fine, and none is allowed.</span>
    </div>
    ${field('Notes', 'task-complete-notes', textArea({ id: 'task-complete-notes', placeholder: 'Optional' }))}
    ${modalActions('Mark Complete', 'task-complete-btn')}
  `);

  const btn = sheet.querySelector('#task-complete-btn');

  sheet.querySelector('#task-driver-list').addEventListener('click', (event) => {
    const row = event.target.closest('.check');
    if (!row) return;
    const id = row.dataset.itemId;
    const nowChecked = row.getAttribute('aria-checked') !== 'true';
    row.setAttribute('aria-checked', String(nowChecked));
    if (nowChecked) chosen.add(id);
    else chosen.delete(id);
    btn.textContent = chosen.size ? `Mark Complete (${chosen.size})` : 'Mark Complete';
  });

  btn.addEventListener('click', async () => {
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Saving…';
    try {
      await completeSlowTask(taskId, [...chosen], sheet.querySelector('#task-complete-notes').value.trim());
      closeModal();
      showSuccess('Marked complete.');
      await loadSlowTasks();
    } catch (err) {
      showError(err.message || 'Could not complete this task. Try again.');
      // The completion may well have landed even on an error — reload rather
      // than leaving a sheet open over a board that has already moved on.
      closeModal();
      await loadSlowTasks();
      btn.disabled = false;
      btn.textContent = label;
    }
  });
}

// ---------------------------------------------------------------------------
// ambient behaviour: auto-refresh and idle return
// ---------------------------------------------------------------------------
function startBoardAutoRefresh() {
  setInterval(() => {
    if (state.view !== 'vehicles' || isModalOpen()) return;
    loadVehicles({ spinner: false });
    refreshTabCounts();
  }, BOARD_REFRESH_MS);
}

let idleTimer = null;
let lastInteraction = Date.now();

function resetIdleTimer() {
  lastInteraction = Date.now();
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (state.view === 'vehicles' && !isModalOpen()) return;
    closeModal();
    leaveFlow();
  }, IDLE_RETURN_MS);
}

['pointerdown', 'keydown', 'input'].forEach((type) => {
  document.addEventListener(type, resetIdleTimer, { passive: true });
});

// Nobody reloads a wall-mounted screen, so it reloads itself when a deploy
// lands — but only sitting idle on the board, never mid-checkout or mid-return.
const versionWatcher = createVersionWatcher({
  url: 'index.html',
  fetchImpl: (...args) => fetch(...args),
  reload: () => window.location.reload(),
  isSafeToReload: () =>
    state.view === 'vehicles' &&
    !isModalOpen() &&
    Date.now() - lastInteraction > IDLE_RETURN_MS,
});

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------
initOfflineBanner();
startTicker();
switchView('vehicles');
refreshTabCounts();
startBoardAutoRefresh();
resetIdleTimer();
versionWatcher.check();
setInterval(() => versionWatcher.check(), VERSION_CHECK_MS);
