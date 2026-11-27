import { useCallback, useEffect, useRef, useState } from "react";
import { CaptureUpdateAction, reconcileElements } from "@excalidraw/excalidraw";
import type {
  BinaryFiles,
  Collaborator,
  ExcalidrawImperativeAPI,
  ExcalidrawProps,
  SocketId,
} from "@excalidraw/excalidraw/types";
import type { ExcalidrawElement, OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import { api, ApiError } from "./api";
import { LiveConnection, type LiveCloseReason, type LivePerson, type LiveStatus } from "./live";
import type { BoardRole } from "./types";

type RemoteElements = Parameters<typeof reconcileElements>[1];
type PointerPayload = Parameters<NonNullable<ExcalidrawProps["onPointerUpdate"]>>[0];

const SEND_INTERVAL_MS = 50;
const POINTER_INTERVAL_MS = 40;
const FILE_RETRY_MS = 15_000;
const MAX_SELECTED_SENT = 200;

export interface LiveBoardState {
  status: LiveStatus;
  others: LivePerson[];
  /** Edits sent but not yet confirmed by the room, plus image uploads in progress. */
  pending: number;
  error: string | null;
}

/**
 * Keeps an open Excalidraw editor in sync with its drawing's room. Local changes are sent as the
 * elements whose version moved past what the room is known to have; remote changes are merged
 * with Excalidraw's own reconcile rule so everyone converges on the same scene.
 */
export function useLiveBoard({
  boardId,
  shareToken,
  editor,
  canEdit,
  onRole,
  onClosed,
}: {
  /** Null until the drawing's editor is mounted. */
  boardId: string | null;
  shareToken?: string;
  editor: ExcalidrawImperativeAPI | null;
  canEdit: boolean;
  onRole?: (role: BoardRole) => void;
  onClosed?: (reason: LiveCloseReason) => void;
}) {
  const [status, setStatus] = useState<LiveStatus>("connecting");
  const [others, setOthers] = useState<LivePerson[]>([]);
  const [unacked, setUnacked] = useState(0);
  const [uploading, setUploading] = useState(0);
  const [serverError, setServerError] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);

  const connection = useRef<LiveConnection | null>(null);
  // Highest version of each element the room is known to have (received from it or sent to it).
  const known = useRef(new Map<string, number>());
  const lastBackground = useRef<string | null>(null);
  const you = useRef<string | null>(null);
  const collaborators = useRef(new Map<SocketId, Collaborator>());
  const uploaded = useRef(new Set<string>());
  const uploadingIds = useRef(new Set<string>());
  const failedUploads = useRef(new Map<string, number>());
  const fetching = useRef(new Set<string>());
  const sendTimer = useRef<number | null>(null);
  const lastPointerAt = useRef(0);
  // Edits made while disconnected; they are resent after the next init.
  const unsynced = useRef(false);

  const canEditRef = useRef(canEdit);
  canEditRef.current = canEdit;
  const callbacks = useRef({ onRole, onClosed });
  callbacks.current = { onRole, onClosed };

  const sendChanges = useCallback(() => {
    const live = connection.current;
    if (!live || !editor || !canEditRef.current) return;
    const changed = editor.getSceneElementsIncludingDeleted()
      .filter((element) => (known.current.get(element.id) ?? -1) < element.version);
    const background = editor.getAppState().viewBackgroundColor;
    const backgroundChanged = lastBackground.current !== null && background !== lastBackground.current;
    if (!changed.length && !backgroundChanged) return;
    if (!live.sendElements(changed, backgroundChanged ? { viewBackgroundColor: background } : undefined)) {
      unsynced.current = true;
      return;
    }
    for (const element of changed) known.current.set(element.id, element.version);
    if (backgroundChanged) lastBackground.current = background;
  }, [editor]);

  const fetchFiles = useCallback((ids: string[]) => {
    if (!editor || !boardId) return;
    const present = editor.getFiles();
    const wanted = [...new Set(ids)].filter((id) => !present[id] && !fetching.current.has(id));
    for (let start = 0; start < wanted.length; start += 100) {
      const batch = wanted.slice(start, start + 100);
      batch.forEach((id) => fetching.current.add(id));
      api.getFiles(boardId, batch, shareToken)
        .then((files) => {
          const list = Object.values(files);
          // Files that came from the server never need uploading back.
          list.forEach((file) => uploaded.current.add(file.id));
          if (list.length) editor.addFiles(list);
        })
        .catch(() => undefined)
        .finally(() => batch.forEach((id) => fetching.current.delete(id)));
    }
  }, [boardId, editor, shareToken]);

  const fetchMissingFiles = useCallback((elements: readonly ExcalidrawElement[]) => {
    const ids = elements
      .filter((element) => element.type === "image" && !element.isDeleted && element.fileId)
      .map((element) => (element as { fileId: string }).fileId);
    if (ids.length) fetchFiles(ids);
  }, [fetchFiles]);

  const uploadFiles = useCallback((files: BinaryFiles) => {
    if (!boardId || !canEditRef.current) return;
    const now = Date.now();
    const ids = Object.keys(files).filter((id) => (
      !uploaded.current.has(id)
      && !uploadingIds.current.has(id)
      && now - (failedUploads.current.get(id) ?? 0) > FILE_RETRY_MS
    ));
    if (!ids.length) return;
    ids.forEach((id) => uploadingIds.current.add(id));
    setUploading(uploadingIds.current.size);
    api.uploadFiles(boardId, Object.fromEntries(ids.map((id) => [id, files[id]])), shareToken)
      .then(() => {
        ids.forEach((id) => {
          uploaded.current.add(id);
          failedUploads.current.delete(id);
        });
        setFileError(null);
        connection.current?.sendFiles(ids);
      })
      .catch((error) => {
        ids.forEach((id) => failedUploads.current.set(id, Date.now()));
        setFileError(error instanceof ApiError && error.status === 413 ? error.message : "An image could not be saved. Retrying…");
      })
      .finally(() => {
        ids.forEach((id) => uploadingIds.current.delete(id));
        setUploading(uploadingIds.current.size);
      });
  }, [boardId, shareToken]);

  const applyCollaborators = useCallback(() => {
    editor?.updateScene({ collaborators: new Map(collaborators.current) });
  }, [editor]);

  useEffect(() => {
    if (!editor || !boardId) return undefined;
    known.current = new Map();
    lastBackground.current = null;
    collaborators.current = new Map();
    uploaded.current = new Set(Object.keys(editor.getFiles()));
    uploadingIds.current = new Set();
    failedUploads.current = new Map();
    fetching.current = new Set();
    unsynced.current = false;
    setStatus("connecting");
    setOthers([]);
    setServerError(null);
    setFileError(null);

    const live = new LiveConnection(boardId, shareToken, {
      onInit: ({ you: sid, elements, appState, error }) => {
        you.current = sid;
        known.current = new Map(elements.map((element) => [element.id, element.version]));
        const background = appState.viewBackgroundColor ?? null;
        lastBackground.current = background;
        const merged = reconcileElements(
          editor.getSceneElementsIncludingDeleted() as readonly OrderedExcalidrawElement[],
          elements as unknown as RemoteElements,
          editor.getAppState(),
        );
        editor.updateScene({
          elements: merged,
          ...(background ? { appState: { viewBackgroundColor: background } } : {}),
          captureUpdate: CaptureUpdateAction.NEVER,
        });
        setServerError(error);
        fetchMissingFiles(merged);
        // Anything edited before connecting, or while offline, is newer than the room's copy.
        unsynced.current = false;
        sendChanges();
        uploadFiles(editor.getFiles());
      },
      onUpdate: (elements, appState) => {
        for (const element of elements) {
          known.current.set(element.id, Math.max(known.current.get(element.id) ?? -1, element.version));
        }
        const background = appState?.viewBackgroundColor;
        if (background) lastBackground.current = background;
        const merged = reconcileElements(
          editor.getSceneElementsIncludingDeleted() as readonly OrderedExcalidrawElement[],
          elements as unknown as RemoteElements,
          editor.getAppState(),
        );
        editor.updateScene({
          elements: merged,
          ...(background ? { appState: { viewBackgroundColor: background } } : {}),
          captureUpdate: CaptureUpdateAction.NEVER,
        });
        fetchMissingFiles(elements);
      },
      onPresence: (people) => {
        const visible = people.filter((person) => person.sid !== you.current);
        const next = new Map<SocketId, Collaborator>();
        for (const person of visible) {
          const sid = person.sid as SocketId;
          next.set(sid, {
            ...collaborators.current.get(sid),
            id: person.sid,
            socketId: sid,
            username: person.login ?? "Guest",
            avatarUrl: person.avatarUrl ?? undefined,
          });
        }
        collaborators.current = next;
        applyCollaborators();
        setOthers(visible);
      },
      onPointer: (sid, pointer, button, selected) => {
        const key = sid as SocketId;
        const current = collaborators.current.get(key);
        if (!current) return;
        collaborators.current.set(key, {
          ...current,
          pointer,
          button,
          selectedElementIds: Object.fromEntries(selected.map((id) => [id, true as const])),
        });
        applyCollaborators();
      },
      onFiles: fetchFiles,
      onRole: (role) => callbacks.current.onRole?.(role),
      onServerError: setServerError,
      onStatus: (next) => {
        setStatus(next);
        if (next !== "live" && collaborators.current.size) {
          collaborators.current = new Map();
          applyCollaborators();
          setOthers([]);
        }
      },
      onPendingChange: setUnacked,
      onClosed: (reason) => callbacks.current.onClosed?.(reason),
    });
    connection.current = live;
    live.start();

    return () => {
      if (sendTimer.current) {
        window.clearTimeout(sendTimer.current);
        sendTimer.current = null;
      }
      // Send what is pending before leaving; the room keeps it even if this socket closes right after.
      try {
        sendChanges();
      } catch {
        // The editor is already gone; edits it held were sent by the last batch.
      }
      live.stop();
      connection.current = null;
    };
  }, [applyCollaborators, boardId, editor, fetchFiles, fetchMissingFiles, sendChanges, shareToken, uploadFiles]);

  /** Call from Excalidraw's onChange. Cheap: real work is batched every 50 ms. */
  const handleChange = useCallback((files: BinaryFiles) => {
    if (!canEditRef.current || !connection.current) return;
    uploadFiles(files);
    if (sendTimer.current) return;
    sendTimer.current = window.setTimeout(() => {
      sendTimer.current = null;
      sendChanges();
    }, SEND_INTERVAL_MS);
  }, [sendChanges, uploadFiles]);

  const handlePointer = useCallback((payload: PointerPayload) => {
    const now = Date.now();
    if (now - lastPointerAt.current < POINTER_INTERVAL_MS || !editor) return;
    lastPointerAt.current = now;
    const selected = Object.keys(editor.getAppState().selectedElementIds).slice(0, MAX_SELECTED_SENT);
    connection.current?.sendPointer(payload.pointer, payload.button, selected);
  }, [editor]);

  const hasUnsavedChanges = useCallback(() => (
    unsynced.current || (connection.current?.pending ?? 0) > 0 || uploadingIds.current.size > 0 || sendTimer.current !== null
  ), []);

  const state: LiveBoardState = {
    status,
    others,
    pending: unacked + uploading,
    error: serverError ?? fileError,
  };
  return { state, handleChange, handlePointer, hasUnsavedChanges };
}
