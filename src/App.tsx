import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CaptureUpdateAction,
  Excalidraw,
  getCommonBounds,
  useHandleLibrary,
  viewportCoordsToSceneCoords,
} from "@excalidraw/excalidraw";
import type {
  AppState,
  BinaryFiles,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";
import type { LibraryPersistenceAdapter } from "@excalidraw/excalidraw/data/library";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import {
  ArrowClockwise,
  BracketsCurly,
  CaretDown,
  CaretLeft,
  CaretRight,
  CaretUp,
  Check,
  FilePlus,
  GithubLogo,
  PencilSimple,
  ShareNetwork,
  SignOut,
  Trash,
  WarningCircle,
  WifiSlash,
  X,
} from "@phosphor-icons/react";
import { api, SESSION_EXPIRED_EVENT } from "./api";
import { isMermaidDefinition, prepareMermaid, renderMermaidPreview, type PreparedMermaid } from "./mermaid";
import type { LiveCloseReason } from "./live";
import { useBoardEvents } from "./useBoardEvents";
import { useLiveBoard, type LiveBoardState } from "./useLiveBoard";
import { dialogs } from "./dialogs";
import { ShareDialog } from "./ShareDialog";
import { isMac, TipButton } from "./TipButton";
import type { BoardRole, BoardScene, BoardSummary, CurrentUser, LoadedScene } from "./types";

type MountedEditor = { api: ExcalidrawImperativeAPI; boardId: string };

// ⌘⌃M on Mac, Ctrl+Alt+M elsewhere. (⌘⇧M also works where the browser lets it through; Dia, for
// one, keeps it for itself.)
const MERMAID_KEYS = isMac ? ["Mod", "Ctrl", "M"] : ["Ctrl", "Alt", "M"];

function isMermaidShortcut(event: KeyboardEvent) {
  if (event.code !== "KeyM" || event.repeat) return false;
  if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey) return true;
  if (isMac) return event.metaKey && event.ctrlKey && !event.altKey && !event.shiftKey;
  // On layouts with AltGr, Ctrl+Alt+M types a character (e.g. µ), so leave it alone while typing.
  const target = event.target as HTMLElement | null;
  const typing = !!target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
  return event.ctrlKey && event.altKey && !event.metaKey && !event.shiftKey && !typing;
}

type MermaidSelection = { id: string; source: string };

const ROLE_RANK: Record<BoardRole, number> = { viewer: 1, editor: 2, owner: 3 };
const SHARE_PATH = /^\/s\/([A-Za-z0-9_-]{32})$/;

function shareTokenFromLocation() {
  return window.location.pathname.match(SHARE_PATH)?.[1] ?? null;
}

function signInHref(shareToken?: string | null) {
  return shareToken ? `/api/auth/github?next=${encodeURIComponent(`/s/${shareToken}`)}` : "/api/auth/github";
}

function roleLabel(role: BoardRole) {
  return role === "viewer" ? "View only" : role === "editor" ? "Can edit" : "Owner";
}

// The library is shared by every drawing, so it is persisted separately from scenes.
// Excalidraw diffs each change against a fresh `load` before calling `save`, which
// keeps imports from several tabs from overwriting each other.
const libraryAdapter: LibraryPersistenceAdapter = {
  load: async () => ({ libraryItems: await api.getLibrary() }),
  save: async ({ libraryItems }) => api.saveLibrary(libraryItems),
};

const MERMAID_EXAMPLE = `flowchart LR
  Browser --> API
  API --> Database`;

function MermaidDialog({
  initialSource,
  isEditing,
  onClose,
  onDetach,
  onInsert,
}: {
  initialSource: string;
  isEditing: boolean;
  onClose: () => void;
  onDetach?: () => void;
  onInsert: (source: string, prepared: PreparedMermaid) => void;
}) {
  const [source, setSource] = useState(initialSource);
  const [previewSvg, setPreviewSvg] = useState("");
  const [prepared, setPrepared] = useState<PreparedMermaid | null>(null);
  const [error, setError] = useState("");
  const [isParsing, setIsParsing] = useState(false);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    setPrepared(null);
    setError("");

    if (!source.trim()) {
      setPreviewSvg("");
      setIsParsing(false);
      return undefined;
    }

    setIsParsing(true);
    // Debounce parsing so normal typing does not repeatedly lay out the whole diagram.
    const timer = window.setTimeout(async () => {
      try {
        const nextPrepared = await prepareMermaid(source);
        if (cancelled) return;
        // Preview the converted Excalidraw elements themselves, not Mermaid's SVG,
        // so what is shown is exactly what Insert will place on the canvas.
        const svg = await renderMermaidPreview(nextPrepared);
        if (cancelled) return;
        setPrepared(nextPrepared);
        setPreviewSvg(svg);
        setError("");
      } catch (parseError) {
        if (!cancelled) {
          setPreviewSvg("");
          setError(parseError instanceof Error ? parseError.message : "Could not parse this diagram.");
        }
      } finally {
        if (!cancelled) setIsParsing(false);
      }
    }, 350);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [source]);

  return (
    <div className="mermaid-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="mermaid-dialog" role="dialog" aria-modal="true" aria-labelledby="mermaid-title">
        <header className="mermaid-dialog-header">
          <div>
            <h2 id="mermaid-title">{isEditing ? "Edit Mermaid" : "Insert Mermaid"}</h2>
            {isEditing && <p>Updating replaces manual changes inside this generated group.</p>}
          </div>
          <button className="collapse-button" onClick={onClose} aria-label="Close Mermaid editor"><X /></button>
        </header>

        <div className="mermaid-dialog-body">
          <label className="mermaid-source">
            <span>Mermaid</span>
            <textarea
              value={source}
              onChange={(event) => setSource(event.target.value)}
              autoFocus
              spellCheck={false}
            />
          </label>
          <div className="mermaid-preview" aria-live="polite">
            <span>
              {prepared
                ? prepared.isImageFallback
                  ? "Preview · inserted as an image (this diagram type has no editable shapes)"
                  : `Preview · ${prepared.elements.length} elements`
                : "Preview"}
            </span>
            <div className={`mermaid-preview-stage ${isParsing && previewSvg ? "is-updating" : ""}`}>
              {error && !isParsing ? (
                <p className="mermaid-error">{error}</p>
              ) : previewSvg ? (
                <div
                  className="mermaid-preview-svg"
                  role="img"
                  aria-label="Mermaid diagram preview"
                  dangerouslySetInnerHTML={{ __html: previewSvg }}
                />
              ) : isParsing ? (
                <div className="mermaid-preview-loading" />
              ) : (
                <p>Enter a Mermaid diagram.</p>
              )}
            </div>
          </div>
        </div>

        <footer className="mermaid-dialog-footer">
          {isEditing && onDetach && <button className="text-button" onClick={onDetach}>Detach</button>}
          <div>
            <button className="text-button" onClick={onClose}>Cancel</button>
            <button
              className="solid-button"
              onClick={() => prepared && onInsert(source, prepared)}
              disabled={!prepared || prepared.elements.length === 0 || isParsing}
            >
              {isEditing ? "Update" : "Insert"}
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
}

const AUTH_ERRORS: Record<string, string> = {
  denied: "GitHub sign-in was cancelled.",
  state: "That sign-in link expired or was already used. Please try again.",
  github: "GitHub could not confirm your account. Please try again.",
  signups_closed: "New sign-ups are paused right now.",
  expired: "Your session expired. Please sign in again.",
};

function SignIn({ reason }: { reason: string }) {
  return (
    <main className="login-shell">
      <div className="login-form">
        <h1>Draw</h1>
        <a className="github-button" href={signInHref()}>
          <GithubLogo weight="fill" />
          <span>Sign in with GitHub</span>
        </a>
        {reason && <p className="form-error" role="alert">{AUTH_ERRORS[reason] ?? "Sign-in failed. Please try again."}</p>}
      </div>
    </main>
  );
}

function LiveStatusLabel({ live, canEdit }: { live: LiveBoardState; canEdit: boolean }) {
  const others = live.others.length;
  const company = others ? ` · ${others} ${others === 1 ? "other" : "others"} here` : "";
  let icon: React.ReactNode;
  let text: string;
  let tone = "";
  if (live.error) {
    icon = <WarningCircle />;
    text = live.error;
    tone = "error";
  } else if (live.status === "connecting") {
    icon = <ArrowClockwise className="spin" />;
    text = "Connecting";
  } else if (live.status === "offline") {
    icon = <WifiSlash />;
    text = canEdit ? "Offline · changes will sync" : "Offline · reconnecting";
    tone = "error";
  } else if (live.status === "closed") {
    icon = <WifiSlash />;
    text = "Disconnected";
    tone = "error";
  } else if (canEdit && live.pending > 0) {
    icon = <ArrowClockwise className="spin" />;
    text = `Saving${company}`;
  } else {
    icon = <Check />;
    text = `${canEdit ? "Saved" : "Live"}${company}`;
  }
  return (
    <span className={`save-status ${tone}`} title={live.error ?? undefined} aria-live="polite">
      {icon}
      <span>{text}</span>
    </span>
  );
}

/** Read-only view of a shared drawing for someone who is not signed in. */
function PublicBoard({ token }: { token: string }) {
  const [board, setBoard] = useState<Awaited<ReturnType<typeof api.openLink>> | null>(null);
  const [scene, setScene] = useState<LoadedScene | null>(null);
  const [error, setError] = useState("");
  const [editor, setEditor] = useState<ExcalidrawImperativeAPI | null>(null);
  const live = useLiveBoard({
    boardId: board && scene ? board.id : null,
    shareToken: token,
    editor,
    canEdit: false,
    onClosed: () => setError("This link is invalid or sharing has been turned off."),
  });

  useEffect(() => {
    let cancelled = false;
    api.openLink(token)
      .then(async (linked) => {
        const loaded = await api.getScene(linked.id, token);
        if (!cancelled) {
          setBoard(linked);
          setScene(loaded);
        }
      })
      .catch((loadError) => {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : "Could not open this drawing.");
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  if (error) {
    return (
      <main className="login-shell">
        <div className="login-form">
          <h1>Draw</h1>
          <p className="form-error" role="alert">{error}</p>
          <a className="github-button" href={signInHref()}><GithubLogo weight="fill" /><span>Sign in with GitHub</span></a>
        </div>
      </main>
    );
  }
  if (!board || !scene) return <div className="loading-screen"><div className="skeleton-canvas" /></div>;

  return (
    <main className="public-shell">
      <header className="editor-header">
        <div className="board-title">
          <strong>{board.name}</strong>
          <span>by {board.ownerLogin} · View only</span>
        </div>
        <div className="header-actions">
          <LiveStatusLabel live={live.state} canEdit={false} />
          <a className="github-button compact" href={signInHref(token)}>
          <GithubLogo weight="fill" />
            <span>{board.linkAccess === "edit" ? "Sign in to edit" : "Sign in"}</span>
          </a>
        </div>
      </header>
      <div className="canvas-wrap">
        <Excalidraw
          initialData={scene}
          viewModeEnabled
          isCollaborating={live.state.status === "live"}
          excalidrawAPI={setEditor}
        />
      </div>
    </main>
  );
}

function Workspace({
  user,
  initialShareToken,
  onSignOut,
}: {
  user: CurrentUser;
  initialShareToken: string | null;
  onSignOut: () => void;
}) {
  const [boards, setBoards] = useState<BoardSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  // Each piece of state records which drawing it belongs to, so nothing from the previous drawing
  // can be paired with the next one while the editor remounts.
  const [scene, setScene] = useState<(BoardScene & { boardId: string }) | null>(null);
  const [isShareOpen, setIsShareOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState("");
  // Let the editor occupy the full viewport without hiding access to either navigation area.
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const [isHeaderOpen, setIsHeaderOpen] = useState(true);
  const [isMermaidOpen, setIsMermaidOpen] = useState(false);
  const [selectedMermaid, setSelectedMermaid] = useState<MermaidSelection | null>(null);
  const excalidrawApi = useRef<ExcalidrawImperativeAPI | null>(null);
  // Held as state so the library and live hooks restart when a drawing remounts the editor.
  const [mounted, setMounted] = useState<MountedEditor | null>(null);
  const editorApi = mounted && mounted.boardId === activeId ? mounted.api : null;

  useHandleLibrary({ excalidrawAPI: editorApi, adapter: libraryAdapter });

  const activeBoard = useMemo(
    () => boards.find((board) => board.id === activeId) ?? null,
    [activeId, boards],
  );
  // Read inside effects that must not re-run whenever the list refreshes.
  const boardsRef = useRef(boards);
  boardsRef.current = boards;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const canEdit = activeBoard ? activeBoard.role !== "viewer" : false;

  const handleRoleChange = useCallback((role: BoardRole) => {
    setBoards((current) => current.map((board) => (board.id === activeIdRef.current ? { ...board, role } : board)));
  }, []);

  // Deleting or leaving a drawing closes its live connection too; that is not news to this user.
  const leavingBoardId = useRef<string | null>(null);

  const handleLiveClosed = useCallback((reason: LiveCloseReason) => {
    const boardId = activeIdRef.current;
    if (boardId === leavingBoardId.current) return;
    const board = boardsRef.current.find((item) => item.id === boardId);
    void dialogs.alert(reason === "gone"
      ? { title: "Drawing deleted", message: `“${board?.name ?? "This drawing"}” was deleted by its owner.` }
      : { title: "Access removed", message: `You no longer have access to “${board?.name ?? "this drawing"}”.` });
    const remaining = boardsRef.current.filter((item) => item.id !== boardId);
    setBoards(remaining);
    setActiveId(remaining[0]?.id ?? null);
  }, []);

  const live = useLiveBoard({
    boardId: editorApi && scene?.boardId === activeId ? activeId : null,
    shareToken: activeBoard?.shareToken,
    editor: editorApi,
    canEdit,
    onRole: handleRoleChange,
    onClosed: handleLiveClosed,
  });
  const liveRef = useRef(live);
  liveRef.current = live;

  // Pushed by the server when drawings are shared with, removed from, renamed or deleted for this
  // user (in this tab or anywhere else), so the sidebar never needs a reload.
  const refreshBoards = useCallback(async () => {
    let fresh: BoardSummary[];
    try {
      fresh = await api.listBoards();
    } catch {
      return;
    }
    setBoards((current) => {
      const freshIds = new Set(fresh.map((board) => board.id));
      const merged = fresh.map((board) => {
        const previous = current.find((item) => item.id === board.id);
        // A share link can grant more than an invite; keep the link's role but take the new name.
        return previous?.shareToken && ROLE_RANK[previous.role] > ROLE_RANK[board.role]
          ? { ...previous, name: board.name, updatedAt: board.updatedAt }
          : board;
      });
      // Drawings opened through a link are not part of the stored list. The open drawing is also kept
      // if it vanished: its live connection reports why (deleted or access removed) and closes it.
      const kept = current.filter((board) => !freshIds.has(board.id) && (board.shareToken || board.id === activeIdRef.current));
      return [...merged, ...kept];
    });
  }, []);
  useBoardEvents(() => void refreshBoards());
  const ownedBoards = boards.filter((board) => board.role === "owner");
  const sharedBoards = boards.filter((board) => board.role !== "owner");

  const loadBoards = useCallback(async () => {
    setIsLoading(true);
    setError("");
    try {
      let nextBoards = await api.listBoards();
      let preferredId: string | null = null;
      if (initialShareToken) {
        try {
          const linked = await api.openLink(initialShareToken);
          const existing = nextBoards.find((board) => board.id === linked.id);
          // Keep whichever grants more: the link may allow editing where an invite only allows viewing.
          if (!existing || ROLE_RANK[linked.role] > ROLE_RANK[existing.role]) {
            const entry: BoardSummary = { ...existing, ...linked, shareToken: initialShareToken };
            nextBoards = existing
              ? nextBoards.map((board) => (board.id === linked.id ? entry : board))
              : [...nextBoards, entry];
          }
          preferredId = linked.id;
        } catch (linkError) {
          void dialogs.alert({
            title: "Link unavailable",
            message: linkError instanceof Error ? linkError.message : "This link could not be opened.",
          });
          window.history.replaceState(null, "", "/");
        }
      }
      setBoards(nextBoards);
      setActiveId((current) => current ?? preferredId ?? nextBoards.find((board) => board.role === "owner")?.id ?? nextBoards[0]?.id ?? null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Could not load drawings.");
    } finally {
      setIsLoading(false);
    }
  }, [initialShareToken]);

  useEffect(() => {
    void loadBoards();
  }, [loadBoards]);

  // Keep the address bar on the share link only while that drawing is open, so a refresh reopens it
  // and nothing else is ever shown under someone else's link.
  useEffect(() => {
    const token = activeBoard?.shareToken;
    const path = token ? `/s/${token}` : "/";
    if (window.location.pathname !== path) window.history.replaceState(null, "", path);
  }, [activeBoard?.shareToken]);

  useEffect(() => {
    const warnIfUnsaved = (event: BeforeUnloadEvent) => {
      if (liveRef.current.hasUnsavedChanges()) event.preventDefault();
    };
    window.addEventListener("beforeunload", warnIfUnsaved);
    return () => window.removeEventListener("beforeunload", warnIfUnsaved);
  }, []);

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (isMermaidShortcut(event)) {
        event.preventDefault();
        setIsMermaidOpen(true);
      }
      // Mod+\ toggles the sidebar and Mod+Shift+\ the top bar. `code` is the physical key, so this
      // works on every keyboard layout; neither Excalidraw nor browsers use these combinations.
      if (mod && !event.altKey && event.code === "Backslash" && !event.repeat) {
        event.preventDefault();
        if (event.shiftKey) setIsHeaderOpen((current) => !current);
        else setIsSidebarOpen((current) => !current);
      }
    };
    // Capture phase, so it still works while Excalidraw's canvas or text editor has focus.
    window.addEventListener("keydown", handleShortcut, true);
    return () => window.removeEventListener("keydown", handleShortcut, true);
  }, []);

  useEffect(() => {
    if (!activeId) {
      setScene(null);
      return;
    }

    let cancelled = false;
    const boardId = activeId;
    const shareToken = boardsRef.current.find((board) => board.id === boardId)?.shareToken;
    setScene(null);
    setError("");
    api.getScene(boardId, shareToken)
      .then(({ version: _version, ...nextScene }) => {
        if (!cancelled) setScene({ ...nextScene, boardId });
      })
      .catch((loadError) => {
        if (!cancelled) {
          setError(loadError instanceof Error ? loadError.message : "Could not load the drawing.");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [activeId]);

  const createBoard = async () => {
    const name = await dialogs.prompt({
      title: "New drawing",
      label: "Name",
      initialValue: "Untitled drawing",
      confirmLabel: "Create",
    });
    if (!name) return;
    let board: BoardSummary;
    try {
      board = await api.createBoard(name);
    } catch (createError) {
      void dialogs.alert({
        title: "Couldn't create the drawing",
        message: createError instanceof Error ? createError.message : "Please try again.",
      });
      return;
    }
    setBoards((current) => [board, ...current]);
    setActiveId(board.id);
  };

  const renameBoard = async (board: BoardSummary) => {
    const name = await dialogs.prompt({ title: "Rename drawing", label: "Name", initialValue: board.name, confirmLabel: "Rename" });
    if (!name || name === board.name) return;
    try {
      const updated = await api.renameBoard(board.id, name);
      setBoards((current) => current.map((item) => (item.id === board.id ? { ...item, ...updated } : item)));
    } catch (renameError) {
      void dialogs.alert({
        title: "Couldn't rename the drawing",
        message: renameError instanceof Error ? renameError.message : "Please try again.",
      });
    }
  };

  const removeFromList = (board: BoardSummary) => {
    const remaining = boards.filter((item) => item.id !== board.id);
    setBoards(remaining);
    if (activeId === board.id) setActiveId(remaining[0]?.id ?? null);
  };

  const deleteBoard = async (board: BoardSummary) => {
    const confirmed = await dialogs.confirm({
      title: "Delete drawing?",
      message: `“${board.name}” will be removed for you and everyone it's shared with.`,
      confirmLabel: "Delete",
      danger: true,
    });
    if (!confirmed) return;
    leavingBoardId.current = board.id;
    try {
      await api.deleteBoard(board.id);
      removeFromList(board);
    } catch (deleteError) {
      leavingBoardId.current = null;
      void dialogs.alert({
        title: "Couldn't delete the drawing",
        message: deleteError instanceof Error ? deleteError.message : "Please try again.",
      });
    }
  };

  const leaveBoard = async (board: BoardSummary) => {
    // A drawing opened only through a link was never stored for this user, so just close it.
    if (board.shareToken) {
      removeFromList(board);
      return;
    }
    const confirmed = await dialogs.confirm({
      title: "Leave drawing?",
      message: `“${board.name}” will be removed from your shared drawings. ${board.ownerLogin} can share it with you again.`,
      confirmLabel: "Leave",
      danger: true,
    });
    if (!confirmed) return;
    try {
      leavingBoardId.current = board.id;
      await api.leaveBoard(board.id, user.githubId);
      removeFromList(board);
    } catch (leaveError) {
      leavingBoardId.current = null;
      void dialogs.alert({
        title: "Couldn't leave the drawing",
        message: leaveError instanceof Error ? leaveError.message : "Please try again.",
      });
    }
  };

  const onChange = (
    elements: readonly ExcalidrawElement[],
    appState: AppState,
    files: BinaryFiles,
  ) => {
    if (!activeId || scene?.boardId !== activeId) return;

    // Surface Mermaid editing only when the current selection belongs to one generated diagram.
    const selectedIds = new Set(Object.keys(appState.selectedElementIds));
    const diagramIds = new Set(elements
      .filter((element) => selectedIds.has(element.id))
      .map((element) => element.customData?.mermaidDiagramId)
      .filter((id): id is string => typeof id === "string"));
    const diagramId = diagramIds.size === 1 ? [...diagramIds][0] : null;
    const sourceElement = diagramId
      ? elements.find((element) => element.customData?.mermaidDiagramId === diagramId && typeof element.customData?.mermaidSource === "string")
      : null;
    const nextSelection = diagramId && sourceElement
      ? { id: diagramId, source: sourceElement.customData!.mermaidSource as string }
      : null;
    setSelectedMermaid((current) => (
      current?.id === nextSelection?.id && current?.source === nextSelection?.source
        ? current
        : nextSelection
    ));

    live.handleChange(files);
  };

  const openMermaidFromPaste = (text?: string) => {
    if (!text || !isMermaidDefinition(text)) return true;
    setSelectedMermaid({ id: "", source: text.trim() });
    setIsMermaidOpen(true);
    return false;
  };

  const applyMermaid = (source: string, prepared: PreparedMermaid) => {
    const editor = excalidrawApi.current;
    if (!editor) return;

    const existing = editor.getSceneElementsIncludingDeleted();
    const editingId = selectedMermaid?.id || null;
    const diagramId = editingId ?? crypto.randomUUID();
    const priorElements = editingId
      ? existing.filter((element) => !element.isDeleted && element.customData?.mermaidDiagramId === editingId)
      : [];
    const [sourceMinX, sourceMinY, sourceMaxX, sourceMaxY] = getCommonBounds(prepared.elements);

    let targetCenter: { x: number; y: number };
    if (priorElements.length) {
      const [minX, minY, maxX, maxY] = getCommonBounds(priorElements);
      targetCenter = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
    } else {
      const appState = editor.getAppState();
      targetCenter = viewportCoordsToSceneCoords({
        clientX: appState.offsetLeft + appState.width / 2,
        clientY: appState.offsetTop + appState.height / 2,
      }, appState);
    }

    const offsetX = targetCenter.x - (sourceMinX + sourceMaxX) / 2;
    const offsetY = targetCenter.y - (sourceMinY + sourceMaxY) / 2;
    const generatedElements = prepared.elements.map((element, index) => ({
      ...element,
      x: element.x + offsetX,
      y: element.y + offsetY,
      groupIds: [...element.groupIds, diagramId],
      customData: {
        ...element.customData,
        mermaidDiagramId: diagramId,
        ...(index === 0 ? { mermaidSource: source } : {}),
      },
    }));
    const generatedIds = Object.fromEntries(
      generatedElements.map((element) => [element.id, true as const]),
    );
    const remainingElements = editingId
      ? existing.filter((element) => element.customData?.mermaidDiagramId !== editingId)
      : existing;

    if (Object.keys(prepared.files).length) editor.addFiles(Object.values(prepared.files));
    editor.updateScene({
      elements: [...remainingElements, ...generatedElements],
      appState: { selectedElementIds: generatedIds },
      captureUpdate: CaptureUpdateAction.IMMEDIATELY,
    });
    editor.setActiveTool({ type: "selection" });
    setSelectedMermaid({ id: diagramId, source });
    setIsMermaidOpen(false);
  };

  const detachMermaid = () => {
    const editor = excalidrawApi.current;
    if (!editor || !selectedMermaid?.id) return;
    const nextElements = editor.getSceneElementsIncludingDeleted().map((element) => {
      if (element.customData?.mermaidDiagramId !== selectedMermaid.id) return element;
      const { mermaidDiagramId: _diagramId, mermaidSource: _source, ...remainingData } = element.customData;
      return {
        ...element,
        customData: Object.keys(remainingData).length ? remainingData : undefined,
      };
    });
    editor.updateScene({ elements: nextElements, captureUpdate: CaptureUpdateAction.IMMEDIATELY });
    setSelectedMermaid(null);
    setIsMermaidOpen(false);
  };

  if (isLoading) {
    return <div className="loading-screen"><div className="skeleton-line" /><div className="skeleton-canvas" /></div>;
  }

  return (
    <main className={`workspace ${isSidebarOpen ? "" : "sidebar-collapsed"}`}>
      <aside className="sidebar">
        <TipButton
          className="collapse-button sidebar-toggle"
          onClick={() => setIsSidebarOpen((current) => !current)}
          aria-expanded={isSidebarOpen}
          aria-label={isSidebarOpen ? "Collapse drawings sidebar" : "Expand drawings sidebar"}
          tip={isSidebarOpen ? "Hide sidebar" : "Show sidebar"}
          keys={["Mod", "\\"]}
          placement="right"
        >
          {isSidebarOpen ? <CaretLeft /> : <CaretRight />}
        </TipButton>
        <div className="brand-row">
          <div className="brand-name">
            <h1>Draw</h1>
            <a
              className="repo-link"
              href="https://github.com/HariharPrasadd/draw"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Draw on GitHub"
              title="View source on GitHub"
            >
              <GithubLogo weight="fill" />
            </a>
          </div>
          <button className="icon-button primary" onClick={() => void createBoard()} aria-label="New drawing">
            <FilePlus />
          </button>
        </div>

        <div className="board-list" aria-label="Drawings">
          {ownedBoards.length === 0 ? (
            <button className="empty-state" onClick={() => void createBoard()}>
              <FilePlus />
              <strong>Create your first drawing</strong>
              <span>It will save automatically.</span>
            </button>
          ) : ownedBoards.map((board) => (
            <div className={`board-row ${board.id === activeId ? "active" : ""}`} key={board.id}>
              <button className="board-select" onClick={() => setActiveId(board.id)}>
                <strong>{board.name}</strong>
                <span>{board.isShared ? "Shared · " : ""}{new Date(board.updatedAt).toLocaleDateString()}</span>
              </button>
              <div className="board-actions">
                <button onClick={() => void renameBoard(board)} aria-label={`Rename ${board.name}`}><PencilSimple /></button>
                <button onClick={() => void deleteBoard(board)} aria-label={`Delete ${board.name}`}><Trash /></button>
              </div>
            </div>
          ))}
          {sharedBoards.length > 0 && <h2 className="board-section">Shared with me</h2>}
          {sharedBoards.map((board) => (
            <div className={`board-row ${board.id === activeId ? "active" : ""}`} key={board.id}>
              <button className="board-select" onClick={() => setActiveId(board.id)}>
                <strong>{board.name}</strong>
                <span>{board.ownerLogin} · {roleLabel(board.role)}{board.shareToken ? " · via link" : ""}</span>
              </button>
              <div className="board-actions">
                <button
                  onClick={() => void leaveBoard(board)}
                  aria-label={board.shareToken ? `Close ${board.name}` : `Remove ${board.name} from shared drawings`}
                  title={board.shareToken ? "Close" : "Remove from my list"}
                >
                  <X />
                </button>
              </div>
            </div>
          ))}
        </div>

        <footer className="account-row">
          {user.avatarUrl && <img src={`${user.avatarUrl}${user.avatarUrl.includes("?") ? "&" : "?"}s=48`} alt="" width={24} height={24} />}
          <span title={user.name ?? user.githubLogin}>{user.githubLogin}</span>
          <button onClick={onSignOut} aria-label="Sign out" title="Sign out"><SignOut /></button>
        </footer>
      </aside>

      <section className={`editor-shell ${isHeaderOpen ? "" : "header-collapsed"}`}>
        <header className="editor-header" aria-hidden={!isHeaderOpen}>
          <div className="board-title">
            <strong>{activeBoard?.name ?? "No drawing selected"}</strong>
            {activeBoard && activeBoard.role !== "owner" && (
              <span>by {activeBoard.ownerLogin} · {roleLabel(activeBoard.role)}</span>
            )}
          </div>
          <div className="header-actions">
            {activeBoard && canEdit && (
              <TipButton
                className="mermaid-trigger"
                onClick={() => setIsMermaidOpen(true)}
                tip={selectedMermaid?.id ? "Edit Mermaid diagram" : "Insert Mermaid diagram"}
                keys={MERMAID_KEYS}
              >
                <BracketsCurly />
                <span>{selectedMermaid?.id ? "Edit Mermaid" : "Mermaid"}</span>
              </TipButton>
            )}
            {activeBoard?.role === "owner" && (
              <TipButton className="mermaid-trigger" onClick={() => setIsShareOpen(true)} tip="Share this drawing">
                <ShareNetwork />
                <span>Share</span>
              </TipButton>
            )}
            {activeBoard && scene && <LiveStatusLabel live={live.state} canEdit={canEdit} />}
            <TipButton
              className="collapse-button"
              onClick={() => setIsHeaderOpen(false)}
              aria-label="Collapse top bar"
              tip="Hide top bar"
              keys={["Mod", "Shift", "\\"]}
            >
              <CaretUp />
            </TipButton>
          </div>
        </header>
        <div className="canvas-wrap">
          {!isHeaderOpen && !(activeId && scene?.boardId === activeId) && (
            <TipButton
              className="collapse-button header-toggle"
              onClick={() => setIsHeaderOpen(true)}
              aria-label="Expand top bar"
              tip="Show top bar"
              keys={["Mod", "Shift", "\\"]}
            >
              <CaretDown />
            </TipButton>
          )}
          {error ? (
            <div className="inline-error">
              <p>{error}</p>
              <button onClick={() => void loadBoards()}>Try again</button>
            </div>
          ) : activeId && scene?.boardId === activeId ? (
            <Excalidraw
              key={activeId}
              initialData={scene}
              onChange={onChange}
              onPointerUpdate={live.handlePointer}
              isCollaborating={live.state.status === "live"}
              viewModeEnabled={!canEdit}
              onPaste={(data) => (canEdit ? openMermaidFromPaste(data.text) : false)}
              // Render the expand control inside Excalidraw's own top-right toolbar so it sits beside
              // the Library button instead of underneath it.
              renderTopRightUI={() => (isHeaderOpen ? null : (
                <TipButton
                  className="header-toggle-inline"
                  onClick={() => setIsHeaderOpen(true)}
                  aria-label="Expand top bar"
                  tip="Show top bar"
                  keys={["Mod", "Shift", "\\"]}
                >
                  <CaretDown />
                </TipButton>
              ))}
              excalidrawAPI={(editor) => {
                excalidrawApi.current = editor;
                setMounted({ api: editor, boardId: activeId });
              }}
            />
          ) : activeId ? (
            <div className="canvas-loading"><div className="skeleton-canvas" /></div>
          ) : (
            <div className="canvas-empty"><FilePlus /><p>Create a drawing to begin.</p></div>
          )}
        </div>
      </section>
      {isShareOpen && activeBoard?.role === "owner" && (
        <ShareDialog
          board={activeBoard}
          onClose={() => setIsShareOpen(false)}
          onChange={(isShared) => setBoards((current) => current.map((board) => (
            board.id === activeBoard.id ? { ...board, isShared } : board
          )))}
        />
      )}
      {isMermaidOpen && canEdit && (
        <MermaidDialog
          initialSource={selectedMermaid?.source || MERMAID_EXAMPLE}
          isEditing={Boolean(selectedMermaid?.id)}
          onClose={() => {
            setIsMermaidOpen(false);
            if (!selectedMermaid?.id) setSelectedMermaid(null);
          }}
          onDetach={selectedMermaid?.id ? detachMermaid : undefined}
          onInsert={applyMermaid}
        />
      )}
    </main>
  );
}

export default function App() {
  const [shareToken] = useState(shareTokenFromLocation);
  const [user, setUser] = useState<CurrentUser | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [authReason, setAuthReason] = useState(() => new URLSearchParams(window.location.search).get("auth_error") ?? "");

  useEffect(() => {
    // Drop the error code from the address bar so a refresh does not repeat the message.
    if (new URLSearchParams(window.location.search).has("auth_error")) {
      window.history.replaceState(null, "", window.location.pathname + window.location.hash);
    }
    api.me()
      .then(setUser)
      .catch(() => setUser(null))
      .finally(() => setAuthChecked(true));
  }, []);

  useEffect(() => {
    const handleExpired = () => {
      setUser((current) => {
        if (current) setAuthReason("expired");
        return null;
      });
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, handleExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, handleExpired);
  }, []);

  const signOut = async () => {
    await api.logout().catch(() => undefined);
    setAuthReason("");
    setUser(null);
  };

  if (!authChecked) return <div className="loading-screen"><div className="skeleton-canvas" /></div>;
  if (!user) return shareToken && !authReason ? <PublicBoard token={shareToken} /> : <SignIn reason={authReason} />;
  // Keying by user guarantees no drawing or library state survives a switch between accounts.
  return <Workspace key={user.id} user={user} initialShareToken={shareToken} onSignOut={() => void signOut()} />;
}
