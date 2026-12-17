import { Separator, toAction } from "@codingame/monaco-vscode-api/vscode/vs/base/common/actions";
import type { LimitAccount } from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { useRef, useSyncExternalStore } from "react";

import {
  hasUsageProviderIcon,
  UsageProviderIcon,
  usageProvider,
} from "../../view/usageProviders.tsx";
import { limitsShelf, paceShare, type ShelfWindow } from "../limits/limits.ts";
import { type LimitsState, limitsStore, refreshLimits } from "../limits/model.ts";
import {
  limitsHiddenProviders,
  limitsShowAll,
  setLimitsProviderShown,
  setLimitsShowAll,
} from "../limits/shelf.ts";
import { limitsWeekend } from "../limits/weekend.ts";
import { EnvironmentChip } from "./DraftCard.tsx";
import { closeShelf, ShelfHeader, ShelfToggle, useReveal } from "./shelves.tsx";

const refreshAction = toAction({
  id: "pult-shell.refreshUsageLimits",
  label: "Refresh Usage Limits",
  run: () => refreshLimits(),
});

/**
 * The Limits shelf (monore `pult/tasks/provider-limits-page.task`):
 * the provider accounts' usage windows with something spent, open until
 * closed, when its icon goes to the tray (`TrayShelves.tsx`), badged with the
 * count of warning windows; while any warns the warning and the spent windows
 * alone, with Show more in the header, else every window with something
 * spent, and gone while none has (`limitsShelf`). A spent window, at 100%,
 * is no warning: its row is dimmed, not in the warning colour. Refresh is the header's hover action and in
 * its right-click, its tooltip when each environment's limits were last
 * checked and the notices. The rows are no jump targets and do nothing on
 * click. `now` is the panel's minute clock, which the pace moves with, but
 * on the weekend (`pult.limits.weekend`, `paceShare`). Its right-click lists
 * each provider with an account, checked while the shelf shows it
 * (`limitsHiddenProviders`).
 */
export function LimitsShelf({ now }: { now: number }) {
  const limits = useSyncExternalStore(limitsStore.subscribe, limitsStore.get);
  const showAll = useSyncExternalStore(limitsShowAll.subscribe, limitsShowAll.get);
  const weekend = useSyncExternalStore(limitsWeekend.subscribe, limitsWeekend.get);
  const hidden = useSyncExternalStore(limitsHiddenProviders.subscribe, limitsHiddenProviders.get);
  const element = useRef<HTMLLIElement>(null);
  useReveal("limits", element);
  const shelf = limitsShelf(limits.accounts, now, showAll, weekend, hidden);
  if (shelf === null) return null;
  const several = limits.checks.length > 1;
  return (
    <li ref={element} className="pult-shelf pult-shelf-limits" data-shelf="limits">
      <ShelfHeader
        shelf="limits"
        label="Limits"
        title={headerTooltip(limits, now)}
        menu={[
          refreshAction,
          new Separator(),
          ...[...new Set(limits.accounts.map((account) => account.driver))].map((driver) =>
            toAction({
              id: `pult-shell.limitsProvider.${driver}`,
              label: usageProvider(driver)?.label ?? String(driver),
              checked: !hidden.has(driver),
              run: () => setLimitsProviderShown(driver, hidden.has(driver)),
            }),
          ),
        ]}
        onClose={() => {
          setLimitsShowAll(false);
          closeShelf("limits");
        }}
        actions={
          <>
            {shelf.toggle === null ? null : (
              <ShelfToggle
                label={shelf.toggle === "all" ? "Show more" : "Show less"}
                icon={showAll ? "chevron-up" : "chevron-down"}
                onToggle={() => setLimitsShowAll(!showAll)}
              />
            )}
            <button
              type="button"
              className="pult-shelf-action pult-limits-refresh"
              title="Refresh Usage Limits"
              aria-label="Refresh usage limits"
              disabled={limits.refreshing}
              onClick={() => void refreshLimits()}
            >
              <i
                className={`codicon codicon-refresh${limits.refreshing ? " codicon-modifier-spin" : ""}`}
                aria-hidden
              />
            </button>
          </>
        }
      />
      <ul className="pult-shelf-cards pult-limits">
        {shelf.accounts.map(({ account, windows }) => (
          <AccountRows
            key={account.key}
            account={account}
            windows={windows}
            several={several}
            now={now}
            weekend={weekend}
          />
        ))}
      </ul>
    </li>
  );
}

/**
 * An account's line, its provider's icon (its colour, for a provider the page
 * has no icon of), its name (its display name, else
 * its email, else the provider's short name), its plan and, while several
 * environments are held, the environments it is logged in on (a hub's
 * account, its hub's name); then a line per window, "Weekly · 84% · resets
 * in 2d 3h", over a bar of the share used with a tick at even pace, which
 * waits over the weekend.
 */
function AccountRows({
  account,
  windows,
  several,
  now,
  weekend,
}: {
  account: LimitAccount;
  windows: ReadonlyArray<ShelfWindow>;
  several: boolean;
  now: number;
  weekend: ReadonlySet<number>;
}) {
  const provider = usageProvider(account.driver);
  const providerName = provider?.label ?? String(account.driver);
  const color = { "--pult-limit-color": provider?.color } as React.CSSProperties;
  return (
    <li className="pult-limits-account" style={color}>
      <div className="pult-limits-account-top">
        {hasUsageProviderIcon(account.driver) ? (
          <span
            className="pult-limits-provider-icon"
            title={providerName}
            aria-label={providerName}
          >
            <UsageProviderIcon driver={account.driver} />
          </span>
        ) : (
          <span className="pult-limits-provider" title={providerName} aria-label={providerName} />
        )}
        <span className="pult-limits-name">
          {account.displayName ?? account.email ?? providerName}
        </span>
        {account.plan === undefined ? null : (
          <span className="pult-limits-plan">{account.plan}</span>
        )}
        {several
          ? account.environments.map((environment) => (
              <EnvironmentChip key={environment.environmentId} label={environment.label} />
            ))
          : null}
        {account.sourceLabel === null ? null : <EnvironmentChip label={account.sourceLabel} />}
      </div>
      <ul className="pult-limits-windows">
        {windows.map(({ window, warning, spent }) => {
          const used = Math.round(window.usedPercent);
          const resets = formatResetsIn(window, now);
          const pace = paceShare(window, now, weekend);
          const text = [
            window.label,
            `${used}%`,
            resets === null ? null : resets.charAt(0).toLowerCase() + resets.slice(1),
          ]
            .filter((part) => part !== null)
            .join(" · ");
          return (
            <li
              key={window.id}
              className={`pult-limits-window${warning ? " pult-limits-window-warning" : ""}${spent ? " pult-limits-window-spent" : ""}`}
            >
              <span className="pult-limits-window-text">{text}</span>
              <span className="pult-limits-bar" aria-hidden>
                <span
                  className="pult-limits-bar-used"
                  style={{ width: `${Math.min(100, window.usedPercent)}%` }}
                />
                {pace === null ? null : (
                  <span className="pult-limits-bar-pace" style={{ left: `${pace * 100}%` }} />
                )}
              </span>
            </li>
          );
        })}
      </ul>
    </li>
  );
}

/** When each environment's limits were last checked, per environment while several are held, then the notices. */
function headerTooltip(limits: LimitsState, now: number): string {
  const several = limits.checks.length > 1;
  // An environment none of whose providers report limits has no check to name.
  const checks = limits.checks.flatMap(({ name, checkedAt }) => {
    if (checkedAt === null) return [];
    const checked = `checked ${ago(checkedAt, now)}`;
    return [several ? `${name}: ${checked}` : checked.charAt(0).toUpperCase() + checked.slice(1)];
  });
  return [...checks, ...limits.notices].join("\n");
}

/** How long ago `iso` was, as the cards' ages read: "just now", "5m ago", "3h ago", "2d ago". */
function ago(iso: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (Number.isNaN(minutes) || minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}
