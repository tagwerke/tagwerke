// How each viewer left each board: which view was showing and which sub-task lists were folded.
// Per browser, in localStorage, like the board's sort and filters (BoardWork, workFilters) — a
// convenience, so a browser that refuses storage just opens every board on the table, unfolded.

import { asBoardView, type BoardView, type ID } from '../types';

const VIEW_KEY = (tabId: ID) => `tw:board-view:${tabId}`;
const COLLAPSED_KEY = (tabId: ID) => `tw:work-collapsed:${tabId}`;
/** A board folds a few parents, not thousands; past this the oldest folds are forgotten. */
const MAX_COLLAPSED = 500;

/** The view this board was last left on. Normalised, so a retired view lands on the table. */
export function readBoardView(tabId: ID): BoardView {
  try {
    return asBoardView(localStorage.getItem(VIEW_KEY(tabId)));
  } catch {
    return 'table';
  }
}

export function writeBoardView(tabId: ID, view: BoardView): void {
  try {
    if (view === 'table') localStorage.removeItem(VIEW_KEY(tabId));
    else localStorage.setItem(VIEW_KEY(tabId), view);
  } catch { /* not remembered */ }
}

/** The parents whose sub-tasks are folded away on this board's table. */
export function readCollapsed(tabId: ID): Set<ID> {
  try {
    const raw = localStorage.getItem(COLLAPSED_KEY(tabId));
    const list: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

export function writeCollapsed(tabId: ID, ids: ReadonlySet<ID>): void {
  try {
    if (ids.size === 0) localStorage.removeItem(COLLAPSED_KEY(tabId));
    else localStorage.setItem(COLLAPSED_KEY(tabId), JSON.stringify([...ids].slice(-MAX_COLLAPSED)));
  } catch { /* not remembered */ }
}
