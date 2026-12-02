import { getService, ICommandService, INotificationService } from "@codingame/monaco-vscode-api";
import { useState } from "react";

import { DRAFT_ICON_ID } from "../drafts/icon.ts";
import { discard, save } from "../drafts/model.ts";
import { showSnoozePresets } from "../threads/park.ts";
import { projectIconUri, useProjectIcons } from "../threads/projectIcon.ts";
import { selectDraft } from "../threads/selection.ts";
import { threadStore } from "../threads/store.ts";
import { JumpHint } from "./JumpHint.tsx";
import { draftKey } from "./order.ts";

/**
 * A draft of a new thread, Inbox's first cards: a thread card's look, the
 * project's icon and name, its `environment`'s label beside them while
 * there are several, with the draft's icon (`DRAFT_ICON_ID`, its tab's too)
 * where a thread's status sits, then its title, or "New Thread" for none.
 * A click selects it (`pult-shell.newThread`). A server's draft (`draft`, its
 * id; `pult/decisions`, `thread-drafts`) shows its title, and on hover offers
 * Snooze, or Wake while snoozed, and Discard, each kept on the server for
 * every page.
 */
export function DraftCard({
  environmentId,
  projectId,
  draft,
  snoozedUntil,
  environment,
  preview,
  selected,
}: {
  environmentId: string;
  projectId: string;
  draft?: string;
  snoozedUntil?: string | null;
  environment: string | undefined;
  preview: string;
  selected: boolean;
}) {
  const project = threadStore.project(environmentId, projectId);
  const name = project?.name ?? "Project";
  useProjectIcons();
  const status = (
    <span className="pult-card-status">
      <i
        className={`codicon codicon-${snoozedUntil == null ? DRAFT_ICON_ID : "bell-slash"}`}
        title={snoozedUntil == null ? "Draft" : "Snoozed draft"}
        aria-label={snoozedUntil == null ? "Draft" : "Snoozed draft"}
      />
    </span>
  );
  const select = () =>
    draft === undefined
      ? void getService(ICommandService).then((commands) =>
          commands.executeCommand("pult-shell.newThread", environmentId, projectId),
        )
      : void selectDraft(environmentId, projectId, draft);
  return (
    <li className={`pult-card pult-card-draft${selected ? " pult-card-selected" : ""}`}>
      {/* A button by role, as a thread's card: its actions are buttons inside it. */}
      <div
        role="button"
        tabIndex={0}
        className="pult-card-select"
        aria-current={selected || undefined}
        onClick={select}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " "))
            return;
          event.preventDefault();
          select();
        }}
      >
        <span className="pult-card-top">
          <img
            className="pult-card-icon"
            src={projectIconUri(
              project ?? { environmentId, name, root: null, icon: null, faviconPath: null },
            ).toString(true)}
            alt=""
          />
          <span className="pult-card-project">{name}</span>
          <EnvironmentChip label={environment} />
          {draft === undefined ? (
            status
          ) : (
            <DraftActions
              environmentId={environmentId}
              draft={draft}
              snoozed={snoozedUntil != null}
              title={preview.length > 0 ? preview : "New Thread"}
            >
              {status}
            </DraftActions>
          )}
        </span>
        <span className="pult-card-title">{preview.length > 0 ? preview : "New Thread"}</span>
        <JumpHint rowKey={draftKey({ environmentId, projectId, draft })} />
      </div>
    </li>
  );
}

/** Tells a refused change of a server's draft, which stays as it was. */
const told = (what: string) => (error: unknown) =>
  void getService(INotificationService).then((notifications) =>
    notifications.error(
      `Pult could not ${what} the draft: ${error instanceof Error ? error.message : String(error)}`,
    ),
  );

/** A server's draft's status, giving way on hover or keyboard focus to Snooze (Wake while snoozed) and Discard, as a thread card's. */
function DraftActions({
  environmentId,
  draft,
  snoozed,
  title,
  children,
}: {
  environmentId: string;
  draft: string;
  snoozed: boolean;
  title: string;
  children: React.ReactNode;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const snooze = (snoozedUntil: string | null) =>
    void save(environmentId, draft, { snoozedUntil }).catch(
      told(snoozedUntil === null ? "wake" : "snooze"),
    );
  return (
    <span className={`pult-card-slot${menuOpen ? " pult-card-slot-open" : ""}`}>
      {children}
      {/* Clicks stop here, short of the card that selects the draft. */}
      <span className="pult-card-actions" onClick={(event) => event.stopPropagation()}>
        {snoozed ? (
          <button
            type="button"
            title="Wake draft"
            aria-label="Wake draft"
            onClick={() => snooze(null)}
          >
            <i className="codicon codicon-bell" aria-hidden />
          </button>
        ) : (
          <button
            type="button"
            title="Snooze"
            aria-label="Snooze draft"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={(event) => {
              setMenuOpen(true);
              void showSnoozePresets(
                event.currentTarget,
                () => setMenuOpen(false),
                snooze,
                undefined,
                `Snooze “${title}” until`,
              );
            }}
          >
            <i className="codicon codicon-clock" aria-hidden />
          </button>
        )}
        <button
          type="button"
          title="Discard draft"
          aria-label="Discard draft"
          onClick={() => void discard(environmentId, draft).catch(told("discard"))}
        >
          <i className="codicon codicon-trash" aria-hidden />
        </button>
      </span>
    </span>
  );
}

/** A card's environment, a small muted chip beside its project, while the page holds several; nothing with `label` undefined. */
export function EnvironmentChip({ label }: { label: string | undefined }) {
  if (label === undefined) return null;
  return (
    <span className="pult-card-environment" title={`Environment: ${label}`}>
      {label}
    </span>
  );
}
