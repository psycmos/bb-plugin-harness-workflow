import { useRef, useState, type KeyboardEvent } from "react";
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import type { Locale } from "./src/i18n/index";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";
import { cn } from "./lib/utils";
import { ErrorLine, HarnessProvider, pendingAttentionCount, useAttentionSummary, useHarness, useSkillProfiles } from "./src/ui/shared";
import { OverviewTab } from "./src/ui/OverviewTab";
import { CockpitTab } from "./src/ui/CockpitTab";
import { ProjectsTab } from "./src/ui/ProjectsTab";
import { TeamTemplatesTab } from "./src/ui/TeamTemplatesTab";
import { ShadowDeciderTab } from "./src/ui/ShadowDeciderTab";
import { CapacityGuardTab } from "./src/ui/CapacityGuardTab";

import { ParametersTab } from "./src/ui/ParametersTab";

type TabId = "overview" | "cockpit" | "projects" | "team" | "decider" | "guard" | "parameters";

function Header({ tab, onTab }: { tab: TabId; onTab: (tab: TabId) => void }) {
  const { locale, m, overview, refresh, setLocale, error } = useHarness();
  const pendingCount = pendingAttentionCount(useAttentionSummary());
  const tabs: Array<{ id: TabId; label: string }> = [
    { id: "overview", label: pendingCount > 0 ? `${m.tabs.overview} (${pendingCount})` : m.tabs.overview },
    { id: "cockpit", label: m.tabs.cockpit },
    { id: "projects", label: m.tabs.projects },
    { id: "team", label: m.tabs.teamAndTemplates },
    { id: "decider", label: m.tabs.shadowDecider },
    { id: "guard", label: m.tabs.capacityAndGuard },
    { id: "parameters", label: m.tabs.parametersAndContracts },
  ];
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [dismissed, setDismissed] = useState<string | null>(null);
  const visibleError = error !== null && error !== dismissed ? error : null;
  const onKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    const index = tabs.findIndex((item) => item.id === tab);
    const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (delta === 0) return;
    event.preventDefault();
    const next = tabs[(index + delta + tabs.length) % tabs.length];
    onTab(next.id);
    tabRefs.current[next.id]?.focus();
  };
  return (
    <header className="flex shrink-0 flex-col gap-2 border-b border-border px-4 pb-0 pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-[12rem] flex-1">
          <h1 className="break-words text-sm font-semibold">{m.plugin.name}</h1>
          <p className="break-words text-xs text-muted-foreground">{m.plugin.tagline}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {pendingCount > 0 ? (
            <button
              type="button"
              onClick={() => onTab("overview")}
              className="inline-flex items-center gap-1 rounded-md bg-primary/15 px-2 py-0.5 text-xs font-medium text-primary transition-colors hover:bg-primary/25"
              data-testid="attention-badge"
            >
              <Icon name="Bell" className="size-3" />
              {locale === "pt"
                ? (pendingCount === 1 ? "1 pendente" : `${pendingCount} pendentes`)
                : `${pendingCount} pending`}
            </button>
          ) : null}
          <span className="rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground" data-testid="mode-badge">
            {overview?.mode === "enhanced" ? m.overview.enhanced : m.overview.standalone}
          </span>
          <span
            className={cn(
              "rounded-md px-2 py-0.5 text-xs font-medium",
              overview?.guardMode === "enforce" ? "bg-destructive/15 text-destructive" : "bg-muted text-muted-foreground",
            )}
            data-testid="guard-badge"
          >
            {overview?.guardMode === "enforce" ? m.capacityAndGuard.enforce : m.capacityAndGuard.advisory}
          </span>
          <div className="flex rounded-md border border-border p-0.5" role="group" aria-label={m.language.label}>
            {(["en", "pt"] as const).map((value: Locale) => (
              <button
                key={value}
                type="button"
                aria-pressed={locale === value}
                onClick={() => void setLocale(value)}
                className={cn(
                  "rounded px-2 py-0.5 text-xs font-medium transition-colors",
                  locale === value ? "bg-foreground text-background" : "text-muted-foreground hover:bg-state-hover",
                )}
                data-testid={`locale-${value}`}
              >
                {value === "en" ? m.language.en : m.language.pt}
              </button>
            ))}
          </div>
          <Button variant="outline" size="sm" onClick={refresh}>
            <Icon name="RefreshCw" className="size-3.5" />
            {m.common.refresh}
          </Button>
        </div>
      </div>
      <div role="tablist" aria-label={m.plugin.name} className="flex gap-1 overflow-x-auto overscroll-x-contain">
        {tabs.map((item) => {
          const selected = item.id === tab;
          return (
            <button
              key={item.id}
              ref={(element) => { tabRefs.current[item.id] = element; }}
              role="tab"
              type="button"
              id={`tab-${item.id}`}
              aria-selected={selected}
              aria-controls={`panel-${item.id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => onTab(item.id)}
              onKeyDown={onKey}
              className={cn(
                "min-h-10 shrink-0 whitespace-nowrap border-b-2 px-3 py-2 text-sm transition-colors",
                selected ? "border-foreground font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
              )}
              data-testid={`tab-button-${item.id}`}
            >
              {item.label}
            </button>
          );
        })}
      </div>
      {visibleError === null ? null : (
        <div className="pb-2">
          <ErrorLine message={visibleError} onClose={() => setDismissed(error)} />
        </div>
      )}
    </header>
  );
}

function HarnessShell() {
  const [tab, setTab] = useState<TabId>("overview");
  const { projectSkills, roleSkills } = useSkillProfiles();
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background text-foreground">
      <Header tab={tab} onTab={setTab} />
      <main className="min-h-0 flex-1 overflow-hidden p-3 sm:p-4 @container">
        <div
          role="tabpanel"
          id={`panel-${tab}`}
          aria-labelledby={`tab-${tab}`}
          className="flex h-full min-h-0 flex-col"
        >
          {tab === "overview" ? <OverviewTab /> : null}
          {tab === "cockpit" ? <CockpitTab /> : null}
          {tab === "projects" ? <ProjectsTab projectSkills={projectSkills} /> : null}
          {tab === "team" ? <TeamTemplatesTab roleSkills={roleSkills} /> : null}
          {tab === "decider" ? <ShadowDeciderTab /> : null}
          {tab === "guard" ? <CapacityGuardTab /> : null}
          {tab === "parameters" ? <ParametersTab /> : null}
        </div>
      </main>
    </div>
  );
}

function HarnessWorkflowPage() {
  return (
    <HarnessProvider>
      <HarnessShell />
    </HarnessProvider>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "harness-workflow",
    title: "Harness Workflow",
    icon: "Workflow",
    path: "harness-workflow",
    component: HarnessWorkflowPage,
  });
});
