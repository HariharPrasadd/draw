import { useEffect, useState, type FormEvent } from "react";
import { ArrowClockwise, Check, Copy, X } from "@phosphor-icons/react";
import { api } from "./api";
import { dialogs } from "./dialogs";
import { Select, type SelectOption } from "./Select";
import type { BoardSummary, LinkAccess, SharingState } from "./types";

type MemberRole = "viewer" | "editor";

const ROLE_OPTIONS: SelectOption<MemberRole>[] = [
  { value: "editor", label: "Can edit" },
  { value: "viewer", label: "Can view" },
];

const LINK_OPTIONS: SelectOption<LinkAccess>[] = [
  { value: "none", label: "Off", hint: "Only people added above can open it" },
  { value: "view", label: "Anyone with the link can view" },
  { value: "edit", label: "Anyone with the link can edit", hint: "Editing needs a GitHub sign-in; everyone else can view" },
];

function avatarFor(githubId: number, avatarUrl: string | null) {
  // GitHub serves every account's avatar by numeric ID, including people who never signed in here.
  const base = avatarUrl ?? `https://avatars.githubusercontent.com/u/${githubId}?v=4`;
  return `${base}${base.includes("?") ? "&" : "?"}s=56`;
}

export function ShareDialog({
  board,
  onClose,
  onChange,
}: {
  board: BoardSummary;
  onClose: () => void;
  onChange: (isShared: boolean) => void;
}) {
  const [sharing, setSharing] = useState<SharingState | null>(null);
  const [login, setLogin] = useState("");
  const [role, setRole] = useState<MemberRole>("editor");
  const [error, setError] = useState("");
  const [isBusy, setIsBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    api.getSharing(board.id)
      .then((state) => !cancelled && setSharing(state))
      .catch((loadError) => !cancelled && setError(loadError instanceof Error ? loadError.message : "Could not load sharing settings."));
    return () => {
      cancelled = true;
    };
  }, [board.id]);

  const run = async (action: () => Promise<SharingState>) => {
    setIsBusy(true);
    setError("");
    try {
      const next = await action();
      setSharing(next);
      onChange(next.linkAccess !== "none" || next.members.length > 0);
      return true;
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : "That did not work. Please try again.");
      return false;
    } finally {
      setIsBusy(false);
    }
  };

  const invite = async (event: FormEvent) => {
    event.preventDefault();
    const name = login.trim().replace(/^@/, "");
    if (!name) return;
    if (await run(() => api.addMember(board.id, name, role))) setLogin("");
  };

  const linkUrl = sharing?.linkToken ? `${window.location.origin}/s/${sharing.linkToken}` : "";

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(linkUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setError("Copy failed. Select the link and copy it manually.");
    }
  };

  const resetLink = async () => {
    if (!sharing) return;
    const confirmed = await dialogs.confirm({
      title: "Reset link?",
      message: "This makes a new link. Anyone using the current one loses access.",
      confirmLabel: "Reset link",
      danger: true,
    });
    if (confirmed) void run(() => api.setLinkAccess(board.id, sharing.linkAccess, true));
  };

  const removeMember = async (githubId: number, githubLogin: string) => {
    const confirmed = await dialogs.confirm({
      title: `Remove ${githubLogin}?`,
      message: `${githubLogin} will lose access right away, including if they have it open now.`,
      confirmLabel: "Remove",
      danger: true,
    });
    if (confirmed) void run(() => api.removeMember(board.id, githubId));
  };

  return (
    <div className="mermaid-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="share-dialog" role="dialog" aria-modal="true" aria-labelledby="share-title">
        <header className="mermaid-dialog-header">
          <h2 id="share-title">Share “{board.name}”</h2>
          <button className="collapse-button" onClick={onClose} aria-label="Close sharing settings"><X /></button>
        </header>

        <div className="share-body">
          <form className="share-invite" onSubmit={(event) => void invite(event)}>
            <input
              value={login}
              onChange={(event) => setLogin(event.target.value)}
              placeholder="GitHub username"
              aria-label="GitHub username"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              maxLength={40}
              autoFocus
            />
            <Select value={role} options={ROLE_OPTIONS} onChange={setRole} ariaLabel="Access for this person" />
            <button className="solid-button" type="submit" disabled={isBusy || !login.trim()}>Share</button>
          </form>

          {error && <p className="share-error" role="alert">{error}</p>}

          {!sharing ? (
            !error && <div className="share-loading" />
          ) : (
            <>
              <ul className="share-members" aria-label="People with access">
                {sharing.members.length === 0 && <li className="share-empty">Only you can open this drawing.</li>}
                {sharing.members.map((member) => (
                  <li key={member.githubId}>
                    <img src={avatarFor(member.githubId, member.avatarUrl)} alt="" width={28} height={28} />
                    <div>
                      <strong>{member.githubLogin}</strong>
                      <span>{member.hasAccount ? member.name ?? "" : "Hasn't signed in yet. It'll be waiting for them."}</span>
                    </div>
                    <Select
                      value={member.role}
                      options={ROLE_OPTIONS}
                      disabled={isBusy}
                      onChange={(next) => void run(() => api.setMemberRole(board.id, member.githubId, next))}
                      ariaLabel={`Access for ${member.githubLogin}`}
                    />
                    <button
                      className="collapse-button"
                      disabled={isBusy}
                      onClick={() => void removeMember(member.githubId, member.githubLogin)}
                      aria-label={`Remove ${member.githubLogin}`}
                      title="Remove access"
                    >
                      <X />
                    </button>
                  </li>
                ))}
              </ul>

              <section className="share-link" aria-label="Link sharing">
                <div className="share-link-setting">
                  <span id="share-link-label">Link</span>
                  <Select
                    value={sharing.linkAccess}
                    options={LINK_OPTIONS}
                    disabled={isBusy}
                    onChange={(next) => void run(() => api.setLinkAccess(board.id, next))}
                    ariaLabel="Link access"
                  />
                </div>
                {linkUrl && (
                  <div className="share-link-row">
                    <input value={linkUrl} readOnly aria-label="Share link" onFocus={(event) => event.target.select()} />
                    <button className="text-button" onClick={() => void copyLink()}>
                      {copied ? <Check /> : <Copy />}
                      <span>{copied ? "Copied" : "Copy"}</span>
                    </button>
                    <button className="collapse-button" onClick={() => void resetLink()} disabled={isBusy} title="Make a new link (the old one stops working)" aria-label="Reset link">
                      <ArrowClockwise />
                    </button>
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
