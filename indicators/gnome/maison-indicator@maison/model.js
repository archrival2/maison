// The indicator's behaviour (docs/indicators.md) as plain functions of the coordinator's messages: no GNOME, no
// I/O, so the same file runs in GNOME Shell and in Maison's tests (test/state/indicator-model.test.mjs). The macOS
// and Windows front ends implement the same rules; the tests' cases are the reference.

/** How long without any frame before the link counts as gone (the coordinator ticks every 15 s). */
export const SILENCE_MS = 35_000;

/** Reconnect after 1, 2, 5, then every 10 s. */
export function reconnectDelayMs(attempt) {
  return [1000, 2000, 5000][attempt] ?? 10_000;
}

/** "unreachable" | "running" | "failed" | "idle": what the icon shows. */
export function iconState(state, connected) {
  if (!connected || !state) return 'unreachable';
  if (state.pool.running > 0) return 'running';
  if (state.pool.lastFailed) return 'failed';
  return 'idle';
}

/** 75 -> "1:15", 3725 -> "1:02:05", 9 -> "0:09". */
export function clock(sec) {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

/** "4 of 5 machines online · 3 of 12 slots · 2 running, 1 waiting" */
export function summaryLine(state) {
  const p = state.pool;
  const jobs = p.running || p.queued ? `${p.running} running${p.queued ? `, ${p.queued} waiting` : ''}` : 'no jobs running';
  return `${p.workersOnline} of ${p.workers} machines online · ${p.slots.used} of ${p.slots.max} slots · ${jobs}`;
}

/** "pc-1   2/4   when asked" */
export function workerLine(w) {
  const what = !w.online
    ? 'offline'
    : !w.healthy
      ? `can't run jobs${w.problem ? `: ${w.problem}` : ''}`
      : w.mode === 'paused'
        ? 'paused'
        : w.mode === 'on-request'
          ? 'when asked'
          : w.busy
            ? `busy: ${w.busy}`
            : '';
  return `${w.id}   ${w.online ? `${w.slots.used}/${w.slots.max}` : '-'}${what ? `   ${what}` : ''}`;
}

const MARK = { passed: '✓', failed: '✗', error: '✗', timeout: '✗', cancelled: '–', running: '▶', queued: '…' };

/** One job as a menu line: running ones with stage and time so far, finished ones with time and its breakdown. */
export function jobLine(j, now) {
  const parts = [j.title + (j.piece ? ` (${j.piece})` : '')];
  if (j.worker) parts.push(j.worker);
  if (j.status === 'running') {
    const so = j.startedAt ? clock((now - j.startedAt) / 1000) : '';
    parts.push(`${j.stage ?? 'running'}${so ? ` ${so}` : ''}${j.progress ? ` ${j.progress.done}/${j.progress.total}` : ''}`);
  } else if (j.status === 'queued') {
    parts.push(`waiting ${clock((now - j.createdAt) / 1000)}`);
  } else {
    const t = j.timings ? Object.entries(j.timings).filter(([k, v]) => k !== 'queue' && v >= 1).map(([k, v]) => `${k} ${clock(v)}`) : [];
    parts.push(`${j.durationSec !== undefined ? clock(j.durationSec) : j.status}${t.length > 1 ? ` (${t.join(', ')})` : ''}`);
    if (j.status === 'failed' && j.tests?.failed) parts.push(`${j.tests.failed} of ${j.tests.total} tests`);
  }
  return `${MARK[j.status] ?? '·'} ${parts.join(' · ')}`;
}

/**
 * The jobs for the menu: what runs, then what waits, at most `max`, and how many `more` there are. Finished jobs are
 * for the dashboard, except the one the icon warns about: the latest, when it failed.
 */
export function menuJobs(state, max = 5) {
  const active = ['running', 'queued'].flatMap((s) => state.jobs.filter((j) => j.status === s));
  const last = state.jobs.find((j) => !cancellable(j) && !j.piece);
  return { jobs: [...active.slice(0, max), ...(state.pool.lastFailed && last ? [last] : [])], more: Math.max(0, active.length - max) };
}

/** The line for local models, or null when none is loaded. */
export const modelsLine = (state) => (state.models === 'no local model loaded' ? null : `Local models: ${state.models}`);

/** Cancel makes sense only while it may still run. */
export const cancellable = (j) => j.status === 'running' || j.status === 'queued';

/** Which jobs notify, as the `notifications` file in the indicator's folder has it, and as the menu says it. */
export const NOTIFY = [
  ['all', 'Every job'],
  ['failures', 'Only failures'],
  ['off', 'Off'],
];

/** What that file says: every job when it's missing or says something else. */
export const notifyChoice = (text) => NOTIFY.find(([c]) => c === text?.trim())?.[0] ?? 'all';

/** A notification for a `finished` message, or null: other machines' jobs and cancelled ones are quiet. */
export function notification(msg, dashboardUrl, choice = 'all') {
  if (!msg || msg.type !== 'finished' || !msg.mine || msg.job.status === 'cancelled') return null;
  if (choice === 'off' || (choice === 'failures' && msg.job.status === 'passed')) return null;
  const word = { passed: 'passed', failed: 'failed', error: 'error', timeout: 'timed out' }[msg.job.status] ?? msg.job.status;
  return { title: `Maison: ${word}`, body: msg.headline, url: `${dashboardUrl.replace(/\/+$/, '')}${msg.path ?? `/jobs/${encodeURIComponent(msg.job.id)}`}`, urgent: msg.job.status !== 'passed' };
}

/** This machine's worker in the state (by the connection's `machine`), or undefined. */
export function ownWorker(state, machine) {
  return state?.workers.find((w) => w.id === machine);
}

export const MODES = [
  ['normal', 'Any time'],
  ['on-request', 'When asked'],
  ['paused', 'Paused'],
];

/** The dashboard's page for this machine's mode when the icon isn't allowed to change it, else null. */
export const modePage = (w) => (w.modeLocked ? `/settings#machine-${encodeURIComponent(w.id)}` : null);

/** The /events URL for a coordinator URL and this machine's name. */
export function eventsUrl(base, host) {
  return `${base.replace(/\/+$/, '').replace(/^http/, 'ws')}/events?host=${encodeURIComponent(host ?? '')}`;
}
