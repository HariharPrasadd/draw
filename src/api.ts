import type { BinaryFiles } from "@excalidraw/excalidraw/types";
import type {
  ApiResponse,
  BoardSummary,
  CurrentUser,
  LinkAccess,
  LinkedBoard,
  LoadedScene,
  SharingState,
  WorkspaceLibrary,
} from "./types";

class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly payload: Record<string, unknown> | null = null,
  ) {
    super(message);
  }
}

export const SESSION_EXPIRED_EVENT = "draw:session-expired";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });

  if (!response.ok) {
    // A session can expire mid-use; let the app return to the sign-in screen.
    if (response.status === 401) window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
    const payload = (await response.json().catch(() => null)) as ({ error?: string } & Record<string, unknown>) | null;
    throw new ApiError(payload?.error ?? "The request failed.", response.status, payload);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  const payload = (await response.json()) as ApiResponse<T>;
  return payload.data;
}

// The share token travels in a header rather than the URL so it stays out of logs.
function shareHeader(token?: string): HeadersInit {
  return token ? { "X-Share-Token": token } : {};
}

export const api = {
  getLibrary: () => request<WorkspaceLibrary>("/library"),
  saveLibrary: (items: WorkspaceLibrary) =>
    request<void>("/library", { method: "PUT", body: JSON.stringify({ items }) }),
  listBoards: () => request<BoardSummary[]>("/boards"),
  createBoard: (name: string) =>
    request<BoardSummary>("/boards", { method: "POST", body: JSON.stringify({ name }) }),
  renameBoard: (id: string, name: string) =>
    request<BoardSummary>(`/boards/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  deleteBoard: (id: string) => request<void>(`/boards/${id}`, { method: "DELETE" }),
  getScene: (id: string, shareToken?: string) =>
    request<LoadedScene>(`/boards/${id}/scene`, { headers: shareHeader(shareToken) }),
  // Scenes are saved through the live connection; images go over HTTP because they can be large.
  uploadFiles: (id: string, files: BinaryFiles, shareToken?: string) =>
    request<{ stored: string[] }>(`/boards/${id}/files`, {
      method: "PUT",
      headers: shareHeader(shareToken),
      body: JSON.stringify({ files }),
    }),
  getFiles: (id: string, ids: string[], shareToken?: string) =>
    request<BinaryFiles>(`/boards/${id}/files?ids=${ids.map(encodeURIComponent).join(",")}`, { headers: shareHeader(shareToken) }),
  openLink: (token: string) => request<LinkedBoard>(`/links/${token}`),
  getSharing: (id: string) => request<SharingState>(`/boards/${id}/sharing`),
  setLinkAccess: (id: string, access: LinkAccess, reset = false) =>
    request<SharingState>(`/boards/${id}/link`, { method: "PUT", body: JSON.stringify({ access, reset }) }),
  addMember: (id: string, login: string, role: "viewer" | "editor") =>
    request<SharingState>(`/boards/${id}/members`, { method: "POST", body: JSON.stringify({ login, role }) }),
  setMemberRole: (id: string, githubId: number, role: "viewer" | "editor") =>
    request<SharingState>(`/boards/${id}/members/${githubId}`, { method: "PATCH", body: JSON.stringify({ role }) }),
  removeMember: (id: string, githubId: number) =>
    request<SharingState>(`/boards/${id}/members/${githubId}`, { method: "DELETE" }),
  leaveBoard: (id: string, githubId: number) =>
    request<void>(`/boards/${id}/members/${githubId}`, { method: "DELETE" }),
  me: () => request<CurrentUser>("/me"),
  logout: () => request<void>("/auth/logout", { method: "POST" }),
};

export { ApiError };
