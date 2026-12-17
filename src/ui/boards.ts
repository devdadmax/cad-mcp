/**
 * Every visitor works on a private board. Its id comes from the server, is the
 * only key to the board, and is remembered in localStorage so the dispatcher
 * view and the connect page agree on which board is "yours".
 */

export const BOARD_ID = /^b-[0-9a-f]{32}$/;
const KEY = 'cad-mcp:board';

export function boardFromPath(pathname: string): string | null {
  const id = pathname.match(/^\/boards\/([^/]+)\/?$/)?.[1];
  return id && BOARD_ID.test(id) ? id : null;
}

export function rememberedBoard(): string | null {
  try {
    const id = localStorage.getItem(KEY);
    return id && BOARD_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

export function rememberBoard(id: string): void {
  try {
    localStorage.setItem(KEY, id);
  } catch {
    // storage is off (private mode or a policy); the board still works for this page
  }
}

export function forgetBoard(id: string): void {
  try {
    if (localStorage.getItem(KEY) === id) localStorage.removeItem(KEY);
  } catch {
    // nothing remembered
  }
}

export const boardPath = (id: string) => `/boards/${id}`;
export const mcpUrlFor = (id: string) => `${location.origin}/boards/${id}/mcp`;

export type Opened = { ok: true; id: string } | { ok: false; message: string };

/** Asks the server for a new private board and remembers it. */
export async function createBoard(): Promise<Opened> {
  try {
    const response = await fetch('/api/boards', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const body = (await response.json().catch(() => ({}))) as { id?: string; message?: string };
    if (response.ok && body.id && BOARD_ID.test(body.id)) {
      rememberBoard(body.id);
      return { ok: true, id: body.id };
    }
    return { ok: false, message: body.message ?? `Could not open a board (${response.status}).` };
  } catch {
    return { ok: false, message: 'Could not reach the server. Check your connection and reload.' };
  }
}

/** True if the board still exists. Boards delete themselves after a stretch without activity. */
export async function boardExists(id: string): Promise<boolean> {
  try {
    const response = await fetch(`/api/boards/${id}/audit?limit=1`);
    return response.status !== 404;
  } catch {
    return true; // offline: keep the id rather than discard it
  }
}
