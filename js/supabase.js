// Binds the data API to the live Supabase client. All query logic lives in
// data.js; this file exists only to construct the real client and re-export the
// same names app.js and admin.js have always imported.

// Pinned to an exact version on purpose. `@2` resolves to whatever esm.sh
// considers newest at page load, so an upstream release could break the kiosk
// mid-shift with no deploy on our side. Bump this deliberately and test.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.112.3';
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from './config.js';
import {
  createDataApi,
  HISTORY_PAGE_SIZE,
  RECENT_SESSION_SCAN,
  VEHICLE_STATUSES,
  SLOW_TASK_PRIORITIES,
  DEFAULT_SLOW_TASK_PRIORITY,
  SLOW_TASK_SCHEDULES,
  DEFAULT_SLOW_TASK_SCHEDULE,
  INTERVAL_UNITS,
} from './data.js';

// A request that hangs (a network filter that swallows connections rather than
// refusing them, a stalled Wi-Fi link) never settles on its own: fetch has no
// timeout. Without one the board sits on "Loading…" forever and the 20-second
// auto-refresh never gets a failure to recover from. Abort after a while so it
// becomes an ordinary error the kiosk can show and retry.
const REQUEST_TIMEOUT_MS = 15000;

function fetchWithTimeout(input, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  // Still honour a caller's own signal (AbortSignal.any is too new for older iPads).
  if (init.signal) {
    if (init.signal.aborted) controller.abort();
    else init.signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  return fetch(input, { ...init, signal: controller.signal }).finally(() => clearTimeout(timer));
}

export const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  global: { fetch: fetchWithTimeout },
});

export {
  HISTORY_PAGE_SIZE,
  RECENT_SESSION_SCAN,
  VEHICLE_STATUSES,
  SLOW_TASK_PRIORITIES,
  DEFAULT_SLOW_TASK_PRIORITY,
  SLOW_TASK_SCHEDULES,
  DEFAULT_SLOW_TASK_SCHEDULE,
  INTERVAL_UNITS,
};

export const {
  fetchActiveDrivers,
  createDriver,
  findDriverByName,
  fetchAllDrivers,
  updateDriver,
  setDriverActive,
  fetchDriverIncidents,
  fetchOpenDriverIncidents,
  createDriverIncident,
  updateDriverIncident,
  setDriverIncidentStatus,
  fetchVehiclesWithAvailability,
  createVehicle,
  updateVehicle,
  setVehicleStatus,
  setVehicleActive,
  setVehicleOilChange,
  reportVehicleIssue,
  fetchOpenVehicleIssues,
  fetchVehicleMaintenanceHistory,
  fetchVehicleIssues,
  setVehicleIssueStatus,
  checkoutVehicle,
  forceCloseSession,
  fetchOpenSessions,
  fetchRecentDriverIds,
  fetchChecklistItems,
  fetchAllChecklistItems,
  createChecklistItem,
  updateChecklistItem,
  setChecklistItemActive,
  reorderChecklistItems,
  returnVehicle,
  fetchClosingItems,
  fetchAllClosingItems,
  createClosingItem,
  updateClosingItem,
  setClosingItemActive,
  reorderClosingItems,
  fetchClosingChecks,
  setClosingItemChecked,
  fetchClosingHistory,
  fetchSlowTasks,
  completeSlowTask,
  fetchSlowTaskCompletions,
  fetchSlowTaskCompletionCounts,
  fetchAllSlowTasks,
  createSlowTask,
  updateSlowTask,
  setSlowTaskActive,
  fetchDriverHistory,
  fetchVehicleHistory,
} = createDataApi(supabase);
