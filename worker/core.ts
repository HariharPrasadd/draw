import type { UserChannel } from "./channel";
import type { BoardRoom } from "./room";

// Shared by the API worker (index.ts) and the per-drawing rooms (room.ts). The entry module may
// only export handlers and classes, so everything both sides need lives here.

export interface Env {
  EXCALIDRAW_DB: D1Database;
  BOARD_ROOMS: DurableObjectNamespace<BoardRoom>;
  USER_CHANNELS: DurableObjectNamespace<UserChannel>;
  EXCALIDRAW_FILES: R2Bucket;
  ASSETS: Fetcher;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  /** "false" stops new accounts from being created; existing users can still sign in. */
  SIGNUPS_OPEN?: string;
  MAX_BOARDS_PER_USER?: string;
  MAX_SCENE_BYTES?: string;
  MAX_STORAGE_BYTES_PER_USER?: string;
  MAX_LIBRARY_BYTES?: string;
}

export interface User {
  id: string;
  githubId: number;
  githubLogin: string;
  name: string | null;
  avatarUrl: string | null;
}

export type Role = "owner" | "editor" | "viewer";
export type LinkAccess = "none" | "view" | "edit";

export interface AccessibleBoard {
  id: string;
  name: string;
  ownerId: string;
  ownerLogin: string;
  createdAt: string;
  updatedAt: string;
  role: Role;
  linkAccess: LinkAccess;
}

export const MB = 1024 * 1024;

const ROLE_RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };
const encoder = new TextEncoder();

function limit(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function limits(env: Env) {
  return {
    boards: limit(env.MAX_BOARDS_PER_USER, 200),
    sceneBytes: limit(env.MAX_SCENE_BYTES, 5 * MB),
    storageBytes: limit(env.MAX_STORAGE_BYTES_PER_USER, 200 * MB),
    libraryBytes: limit(env.MAX_LIBRARY_BYTES, 20 * MB),
  };
}

export function timingSafeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let mismatch = 0;
  for (let index = 0; index < left.length; index += 1) {
    mismatch |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return mismatch === 0;
}

export function byteLength(value: string): number {
  return encoder.encode(value).byteLength;
}

// ---------------------------------------------------------------------------
// Storage accounting

export async function storageUsed(env: Env, userId: string): Promise<number> {
  // Trashed drawings still occupy storage, so they count until they are purged.
  const row = await env.EXCALIDRAW_DB.prepare(
    `SELECT
       COALESCE((SELECT SUM(scene_bytes) FROM boards WHERE owner_id = ?1), 0) +
       COALESCE((SELECT SUM(board_files.size_bytes) FROM board_files
                 JOIN boards ON boards.id = board_files.board_id WHERE boards.owner_id = ?1), 0) AS used`,
  ).bind(userId).first<{ used: number }>();
  return row?.used ?? 0;
}

// ---------------------------------------------------------------------------
// Access control
//
// A person's role on a drawing is the strongest of: owning it, being invited by GitHub ID, or
// holding its share link. Anyone without a role gets the same 404 as for a missing drawing.

interface BoardAccessRow {
  id: string;
  name: string;
  owner_id: string;
  owner_login: string;
  created_at: string;
  updated_at: string;
  link_access: LinkAccess;
  link_token: string | null;
  member_role: "viewer" | "editor" | null;
}

export async function resolveBoard(
  env: Env,
  boardId: string,
  user: User | null,
  shareToken: string | null,
): Promise<AccessibleBoard | null> {
  const row = await env.EXCALIDRAW_DB.prepare(
    `SELECT boards.id, boards.name, boards.owner_id, owners.github_login AS owner_login,
            boards.created_at, boards.updated_at, boards.link_access, boards.link_token,
            (SELECT role FROM board_members WHERE board_id = boards.id AND github_id = ?2) AS member_role
     FROM boards JOIN users AS owners ON owners.id = boards.owner_id
     WHERE boards.id = ?1 AND boards.deleted_at IS NULL`,
  ).bind(boardId, user?.githubId ?? -1).first<BoardAccessRow>();
  if (!row) return null;

  let role: Role | null = null;
  const grant = (candidate: Role) => {
    if (!role || ROLE_RANK[candidate] > ROLE_RANK[role]) role = candidate;
  };
  if (user && row.owner_id === user.id) grant("owner");
  if (user && row.member_role) grant(row.member_role);
  if (shareToken && row.link_token && row.link_access !== "none" && timingSafeEqual(shareToken, row.link_token)) {
    // Editing through a link needs a signed-in account so every change is attributable.
    grant(row.link_access === "edit" && user ? "editor" : "viewer");
  }
  if (!role) return null;

  return {
    id: row.id,
    name: row.name,
    ownerId: row.owner_id,
    ownerLogin: row.owner_login,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    role,
    linkAccess: row.link_access,
  };
}
