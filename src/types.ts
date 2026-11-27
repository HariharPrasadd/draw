import type {
  AppState,
  BinaryFiles,
  ExcalidrawInitialDataState,
  LibraryItems,
} from "@excalidraw/excalidraw/types";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";

export type BoardRole = "owner" | "editor" | "viewer";
export type LinkAccess = "none" | "view" | "edit";

export interface BoardSummary {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  role: BoardRole;
  ownerLogin: string;
  /** Owner only: whether the link is on or anyone has been invited. */
  isShared?: boolean;
  /** Set when this drawing was opened through a share link rather than ownership or an invite. */
  shareToken?: string;
}

export interface LinkedBoard extends BoardSummary {
  linkAccess: LinkAccess;
}

export interface BoardScene extends ExcalidrawInitialDataState {
  elements: readonly ExcalidrawElement[];
  appState?: Partial<AppState>;
  files?: BinaryFiles;
}

export interface LoadedScene extends BoardScene {
  version: number;
}

export interface BoardMember {
  githubId: number;
  githubLogin: string;
  name: string | null;
  avatarUrl: string | null;
  role: "viewer" | "editor";
  /** False until the person signs in for the first time; the drawing is waiting for them. */
  hasAccount: boolean;
}

export interface SharingState {
  linkAccess: LinkAccess;
  linkToken: string | null;
  members: BoardMember[];
}

export interface ApiResponse<T> {
  data: T;
}

export type WorkspaceLibrary = LibraryItems;

export interface CurrentUser {
  id: string;
  githubId: number;
  githubLogin: string;
  name: string | null;
  avatarUrl: string | null;
}
