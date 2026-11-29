import { useCallback, useEffect, useMemo, useState } from "react";
import {
  RiAddLine,
  RiAlertLine,
  RiArrowLeftLine,
  RiArrowRightLine,
  RiCheckboxCircleLine,
  RiCpuLine,
  RiHardDrive2Line,
  RiInformationLine,
  RiLoader4Line,
  RiPlayCircleLine,
  RiRfidLine,
  RiShieldCheckLine,
  RiTimeLine,
  RiToolsLine,
  RiUserFollowLine,
  RiWifiLine,
} from "@remixicon/react";
import { PROJECT_CATEGORY_LABELS, type ProjectCategory } from "@homecoreos/shared";
import { toast } from "sonner";
import { apiFetch, invalidateApiCache } from "@/lib/api";
import { useLiveSync } from "@/lib/realtime/RealtimeProvider";
import { useEffectiveTimezone } from "@/lib/timezone";
import { PageHeroHeader } from "@/components/shared/PageHeroHeader";
import { StatusAlert } from "@/components/shared/AppUi";
import { Badge } from "@/components/reui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "cn";
import type {
  ProjectRecord,
  TemplateCatalogSummary,
  TemplateEvaluatedBoard,
} from "./types";

export interface ProjectsHubPageProps {
  canManage: boolean;
  onNavigate: (path: string) => void;
}

export function ProjectsHubPage({ canManage, onNavigate }: ProjectsHubPageProps) {
  const effectiveTimezone = useEffectiveTimezone();
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [templates, setTemplates] = useState<TemplateCatalogSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [selectedCategory, setSelectedCategory] = useState<"all" | ProjectCategory>(
    "all"
  );

  // Quick Start Project dialog state
  const [startTemplate, setStartTemplate] = useState<TemplateCatalogSummary | null>(
    null
  );
  const [newProjectName, setNewProjectName] = useState("");
  const [newLocationLabel, setNewLocationLabel] = useState("");
  const [creating, setCreating] = useState(false);

  const loadHub = useCallback(async () => {
    try {
      const [projRes, tplRes] = await Promise.all([
        apiFetch<{ projects: ProjectRecord[] }>("/api/projects"),
        apiFetch<{ templates: TemplateCatalogSummary[] }>("/api/projects/templates"),
      ]);
      setProjects(projRes.projects);
      setTemplates(tplRes.templates);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to load Projects catalog."
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadHub();
  }, [loadHub]);

  useLiveSync(loadHub, { kinds: ["project", "board"] });

  const filteredTemplates = useMemo(() => {
    const q = search.trim().toLowerCase();
    return templates.filter((tpl) => {
      if (selectedCategory !== "all" && tpl.category !== selectedCategory) return false;
      if (!q) return true;
      return (
        tpl.name.toLowerCase().includes(q) ||
        tpl.tagline.toLowerCase().includes(q) ||
        tpl.shortDescription.toLowerCase().includes(q) ||
        tpl.components.some((c) => c.name.toLowerCase().includes(q))
      );
    });
  }, [search, selectedCategory, templates]);

  const filteredProjects = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.template_slug.toLowerCase().includes(q) ||
        (p.board?.board_model ?? "").toLowerCase().includes(q)
    );
  }, [projects, search]);

  function openQuickStart(tpl: TemplateCatalogSummary) {
    setStartTemplate(tpl);
    setNewProjectName(tpl.defaultProjectName || tpl.name);
    setNewLocationLabel("");
  }

  async function handleStartProject() {
    if (!startTemplate || !newProjectName.trim()) return;
    setCreating(true);
    try {
      const res = await apiFetch<{ project: ProjectRecord }>("/api/projects", {
        method: "POST",
        body: JSON.stringify({
          templateSlug: startTemplate.slug,
          name: newProjectName.trim(),
          locationLabel: newLocationLabel.trim(),
          timezone: effectiveTimezone || "UTC",
        }),
      });
      invalidateApiCache("/api/projects");
      toast.success(`Created "${res.project.name}" — starting hardware setup wizard.`);
      setStartTemplate(null);
      onNavigate(`/projects/${res.project.id}/setup`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not create project.");
    } finally {
      setCreating(false);
    }
  }

  const activeProjects = filteredProjects.filter((p) => p.status !== "setup_in_progress");
  const draftProjects = filteredProjects.filter((p) => p.status === "setup_in_progress");

  return (
    <div className="space-y-8 pb-10" data-testid="projects-hub-page">
      <PageHeroHeader
        tone="teal"
        ariaLabel="Hardware Projects Hub"
        title="Projects"
        subtitle="Build dedicated hardware systems on ESP32 boards — complete with verified wiring diagrams, isolated project firmware, guided setup, and cloud operational workspaces."
        leftIcons={[
          <RiRfidLine key="l1" className="size-full" />,
          <RiCpuLine key="l2" className="size-full" />,
          <RiHardDrive2Line key="l3" className="size-full" />,
        ]}
        rightIcons={[
          <RiUserFollowLine key="r1" className="size-full" />,
          <RiShieldCheckLine key="r2" className="size-full" />,
          <RiWifiLine key="r3" className="size-full" />,
        ]}
        searchValue={search}
        onSearchChange={setSearch}
        searchPlaceholder="Search installed projects, Attendly, RC522, ESP32..."
        searchAriaLabel="Search projects and templates"
      />

      {loading ? (
        <div className="flex items-center justify-center gap-2 rounded-2xl border border-border bg-card py-14 text-xs text-muted-foreground">
          <RiLoader4Line className="size-4 animate-spin" />
          Loading hardware projects...
        </div>
      ) : (
        <>
          {/* Section 1: Installed Active Projects */}
          {activeProjects.length > 0 && (
            <section className="space-y-3" aria-label="Installed Projects">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-base font-semibold text-foreground">
                    Installed Projects
                  </h2>
                  <p className="text-xs text-muted-foreground">
                    Dedicated ESP32 hardware terminals operating on your account.
                  </p>
                </div>
                <Badge variant="outline" size="sm">
                  {activeProjects.length} Active
                </Badge>
              </div>

              <div className="grid gap-4 md:grid-cols-2">
                {activeProjects.map((proj) => {
                  const boardOnline = proj.board?.status === "online";
                  return (
                    <div
                      key={proj.id}
                      className="flex flex-col justify-between rounded-2xl border border-border bg-card p-5 shadow-xs transition-colors hover:border-foreground/20"
                    >
                      <div className="space-y-3">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="truncate text-base font-semibold text-foreground">
                                {proj.name}
                              </span>
                              <Badge
                                variant={proj.status === "active" ? "success" : "warning"}
                                size="sm"
                              >
                                {proj.status === "active" ? "Active" : "Paused"}
                              </Badge>
                            </div>
                            <p className="mt-0.5 text-xs text-muted-foreground">
                              {proj.template?.name ?? "Attendly"} ·{" "}
                              {proj.settings?.locationLabel || "Main Terminal"} ·{" "}
                              {proj.timezone}
                            </p>
                          </div>

                          <Badge
                            variant={boardOnline ? "success" : "outline"}
                            size="sm"
                            className="shrink-0"
                          >
                            <span
                              className={cn(
                                "mr-1.5 inline-block size-1.5 rounded-full",
                                boardOnline ? "bg-emerald-500" : "bg-muted-foreground"
                              )}
                            />
                            {boardOnline ? "Board Online" : "Board Offline"}
                          </Badge>
                        </div>

                        {/* Live Today Attendance Snapshot */}
                        {proj.metrics && (
                          <div className="grid grid-cols-4 gap-2 rounded-xl border border-border/70 bg-muted/30 p-3 text-center">
                            <div>
                              <div className="font-mono text-sm font-semibold text-emerald-600 dark:text-emerald-400">
                                {proj.metrics.presentToday}
                              </div>
                              <div className="text-[11px] text-muted-foreground">
                                Present
                              </div>
                            </div>
                            <div>
                              <div className="font-mono text-sm font-semibold text-amber-600 dark:text-amber-400">
                                {proj.metrics.lateToday}
                              </div>
                              <div className="text-[11px] text-muted-foreground">
                                Late
                              </div>
                            </div>
                            <div>
                              <div className="font-mono text-sm font-semibold text-sky-600 dark:text-sky-400">
                                {proj.metrics.checkedOutToday}
                              </div>
                              <div className="text-[11px] text-muted-foreground">
                                Out
                              </div>
                            </div>
                            <div>
                              <div className="font-mono text-sm font-semibold text-foreground">
                                {proj.metrics.activeEmployees}
                              </div>
                              <div className="text-[11px] text-muted-foreground">
                                Staff
                              </div>
                            </div>
                          </div>
                        )}

                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                          <span className="flex items-center gap-1.5">
                            <RiCpuLine className="size-3.5" />
                            {proj.board?.board_model ?? "No board assigned"}
                          </span>
                          {proj.board?.firmware_version && (
                            <span className="font-mono">
                              HomecoreOS-Access v{proj.board.firmware_version}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="mt-4 flex items-center justify-end gap-2 border-t border-border/70 pt-3">
                        <Button
                          size="sm"
                          onClick={() => onNavigate(`/projects/${proj.id}`)}
                        >
                          Open Attendly Workspace
                          <RiArrowRightLine className="ml-1.5 size-3.5" />
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Section 2: Resumable In-Progress Setup Drafts */}
          {draftProjects.length > 0 && (
            <section className="space-y-3" aria-label="Setup In Progress">
              <div>
                <h2 className="text-base font-semibold text-foreground">
                  Continue Hardware Installation
                </h2>
                <p className="text-xs text-muted-foreground">
                  Saved project installation drafts you can resume at your exact wizard step.
                </p>
              </div>
              <div className="grid gap-3 md:grid-cols-2">
                {draftProjects.map((draft) => (
                  <div
                    key={draft.id}
                    className="flex items-center justify-between gap-4 rounded-2xl border border-dashed border-border bg-card/70 px-5 py-4"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-semibold text-foreground">
                          {draft.name}
                        </span>
                        <Badge variant="warning" size="sm">
                          Step {draft.setup_step} of 7
                        </Badge>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {draft.board?.board_model ?? "Board selection pending"} ·{" "}
                        {draft.template?.name ?? "Attendly"}
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => onNavigate(`/projects/${draft.id}/setup`)}
                    >
                      Resume Setup
                      <RiArrowRightLine className="ml-1.5 size-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Section 3: Project Templates Catalog */}
          <section className="space-y-4" aria-label="Available Hardware Project Templates">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-foreground">
                  Hardware Project Catalog
                </h2>
                <p className="text-xs text-muted-foreground">
                  Turnkey ESP32 hardware appliances with step-by-step wiring, dedicated firmware, and full cloud software.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant={selectedCategory === "all" ? "default" : "outline"}
                  onClick={() => setSelectedCategory("all")}
                >
                  All Categories
                </Button>
                {(
                  Object.entries(PROJECT_CATEGORY_LABELS) as Array<
                    [ProjectCategory, string]
                  >
                ).map(([catKey, label]) => (
                  <Button
                    key={catKey}
                    size="sm"
                    variant={selectedCategory === catKey ? "default" : "outline"}
                    onClick={() => setSelectedCategory(catKey)}
                  >
                    {label}
                  </Button>
                ))}
              </div>
            </div>

            {filteredTemplates.length === 0 ? (
              <div className="rounded-2xl border border-border bg-card px-6 py-10 text-center text-xs text-muted-foreground">
                No project templates match this filter yet. More hardware appliances (Keypad Door Access, Environmental Station, Smart Utility Meter) plug into this catalog architecture next.
              </div>
            ) : (
              <div className="grid gap-5 lg:grid-cols-2">
                {filteredTemplates.map((tpl) => (
                  <article
                    key={tpl.id}
                    className="flex flex-col justify-between rounded-2xl border border-border bg-card p-6 shadow-xs"
                  >
                    <div className="space-y-4">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge variant="info" size="sm">
                              {tpl.categoryLabel}
                            </Badge>
                            <Badge variant="outline" size="sm">
                              {tpl.difficulty}
                            </Badge>
                            <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
                              <RiTimeLine className="size-3.5" />~{tpl.estimatedMinutes} min build
                            </span>
                          </div>
                          <h3 className="pt-1 text-lg font-bold tracking-tight text-foreground">
                            {tpl.name} — {tpl.tagline}
                          </h3>
                        </div>
                      </div>

                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {tpl.shortDescription}
                      </p>

                      {/* Key Hardware Specs Strip */}
                      <div className="grid grid-cols-3 gap-2 rounded-xl border border-border/80 bg-muted/30 p-3 text-xs">
                        <div>
                          <div className="text-[11px] text-muted-foreground">
                            Compatible Boards
                          </div>
                          <div className="mt-0.5 font-semibold text-foreground">
                            {tpl.compatibleBoardCount} Wi-Fi ESP32 Models
                          </div>
                        </div>
                        <div>
                          <div className="text-[11px] text-muted-foreground">
                            Dedicated Firmware
                          </div>
                          <div className="mt-0.5 font-mono font-semibold text-foreground">
                            {tpl.firmware.displayName}
                          </div>
                        </div>
                        <div>
                          <div className="text-[11px] text-muted-foreground">
                            Core Peripherals
                          </div>
                          <div className="mt-0.5 font-semibold text-foreground">
                            RC522 + Buzzer + OLED
                          </div>
                        </div>
                      </div>

                      {/* Required Hardware Chips */}
                      <div className="flex flex-wrap gap-1.5">
                        {tpl.components.map((comp) => (
                          <span
                            key={comp.id}
                            className={cn(
                              "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px]",
                              comp.required
                                ? "border-border bg-muted/40 text-foreground"
                                : "border-dashed border-border text-muted-foreground"
                            )}
                          >
                            {comp.name}
                            {!comp.required && " (Optional)"}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="mt-6 flex flex-wrap items-center justify-between gap-2 border-t border-border/80 pt-4">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => onNavigate(`/projects/templates/${tpl.slug}`)}
                      >
                        View Hardware Guide & Specs
                      </Button>

                      {canManage && (
                        <Button size="sm" onClick={() => openQuickStart(tpl)}>
                          <RiAddLine className="mr-1 size-4" />
                          Install {tpl.name}
                        </Button>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {/* Start New Project Installation Modal */}
      <Dialog
        open={Boolean(startTemplate)}
        onOpenChange={(open) => !open && setStartTemplate(null)}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              Install {startTemplate?.name ?? "Project"} Hardware System
            </DialogTitle>
            <DialogDescription>
              Create your permanent project workspace. You will select your exact ESP32 board, inspect the pin-to-pin wiring diagram, flash{" "}
              <code className="font-mono">HomecoreOS-Access</code>, and pair your reader step by step.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 py-2">
            <div className="space-y-1.5">
              <label
                htmlFor="new-project-name"
                className="text-xs font-medium text-foreground"
              >
                Project Name
              </label>
              <Input
                id="new-project-name"
                value={newProjectName}
                onChange={(e) => setNewProjectName(e.target.value)}
                placeholder="e.g., Main Office Attendly"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="new-project-location"
                className="text-xs font-medium text-foreground"
              >
                Terminal Location (Optional)
              </label>
              <Input
                id="new-project-location"
                value={newLocationLabel}
                onChange={(e) => setNewLocationLabel(e.target.value)}
                placeholder="e.g., Ground Floor Reception"
              />
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setStartTemplate(null)}>
              Cancel
            </Button>
            <Button
              disabled={!newProjectName.trim() || creating}
              onClick={() => void handleStartProject()}
            >
              {creating ? (
                <>
                  <RiLoader4Line className="mr-1.5 size-4 animate-spin" />
                  Creating...
                </>
              ) : (
                <>
                  Launch 7-Step Setup Wizard
                  <RiArrowRightLine className="ml-1.5 size-4" />
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// =============================================================================
// PROJECT TEMPLATE DETAIL PAGE (/projects/templates/:slug)
// =============================================================================

export function ProjectTemplateDetailPage({
  slug,
  canManage,
  onNavigate,
}: {
  slug: string;
  canManage: boolean;
  onNavigate: (path: string) => void;
}) {
  const effectiveTimezone = useEffectiveTimezone();
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [detail, setDetail] = useState<{
    template: TemplateCatalogSummary;
    compatibleBoards: TemplateEvaluatedBoard[];
    incompatibleBoards: TemplateEvaluatedBoard[];
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      try {
        const res = await apiFetch<{
          template: TemplateCatalogSummary;
          compatibleBoards: TemplateEvaluatedBoard[];
          incompatibleBoards: TemplateEvaluatedBoard[];
        }>(`/api/projects/templates/${slug}`);
        if (!cancelled) setDetail(res);
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : "Could not load project template."
        );
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [slug]);

  async function handleStartQuickInstall(boardProfileId?: string) {
    if (!detail) return;
    setCreating(true);
    try {
      const res = await apiFetch<{ project: ProjectRecord }>("/api/projects", {
        method: "POST",
        body: JSON.stringify({
          templateSlug: detail.template.slug,
          name: detail.template.defaultProjectName || detail.template.name,
          timezone: effectiveTimezone || "UTC",
          ...(boardProfileId ? { boardProfileId } : {}),
        }),
      });
      invalidateApiCache("/api/projects");
      onNavigate(`/projects/${res.project.id}/setup`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not create project.");
    } finally {
      setCreating(false);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-20 text-xs text-muted-foreground">
        <RiLoader4Line className="size-4 animate-spin" />
        Loading template specification...
      </div>
    );
  }

  if (!detail) {
    return (
      <StatusAlert tone="danger" title="Template not found">
        The requested hardware project template could not be loaded.
      </StatusAlert>
    );
  }

  const { template, compatibleBoards, incompatibleBoards } = detail;

  return (
    <div className="space-y-6 pb-12" data-testid="project-template-detail-page">
      {/* Top Breadcrumb & Primary CTA */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button variant="outline" size="sm" onClick={() => onNavigate("/projects")}>
          <RiArrowLeftLine className="mr-1.5 size-4" />
          Back to Projects
        </Button>

        {canManage && (
          <Button
            disabled={creating}
            onClick={() => void handleStartQuickInstall()}
          >
            <RiPlayCircleLine className="mr-1.5 size-4" />
            {creating ? "Starting Wizard..." : `Start ${template.name} Installation`}
          </Button>
        )}
      </div>

      {/* Header Card */}
      <div className="rounded-2xl border border-border bg-card p-6 shadow-xs">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="info" size="sm">
            {template.categoryLabel}
          </Badge>
          <Badge variant="outline" size="sm">
            {template.difficulty}
          </Badge>
          <Badge variant="outline" size="sm">
            ~{template.estimatedMinutes} minutes
          </Badge>
          <Badge variant="success" size="sm">
            Firmware: {template.firmware.displayName}
          </Badge>
        </div>

        <h1 className="mt-3 text-2xl font-bold tracking-tight text-foreground">
          {template.name} — {template.tagline}
        </h1>
        <p className="mt-2 max-w-3xl text-sm leading-relaxed text-muted-foreground">
          {template.overview}
        </p>

        <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {template.features.map((feat) => (
            <div
              key={feat.id}
              className="rounded-xl border border-border/80 bg-muted/25 p-3.5"
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                <RiCheckboxCircleLine className="size-4 shrink-0 text-emerald-500" />
                {feat.title}
              </div>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                {feat.description}
              </p>
            </div>
          ))}
        </div>
      </div>

      {/* Required Hardware Bill of Materials */}
      <div className="rounded-2xl border border-border bg-card p-6 shadow-xs">
        <div className="flex items-center gap-2">
          <RiToolsLine className="size-4 text-teal-600 dark:text-teal-400" />
          <h2 className="text-base font-semibold text-foreground">
            Required & Optional Hardware Components
          </h2>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          Verify operating voltages before wiring. In particular, MFRC522 modules must only be powered from 3.3V.
        </p>

        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-border bg-muted/30 text-[11px] uppercase tracking-wider text-muted-foreground">
                <th className="px-3.5 py-2.5">Component</th>
                <th className="px-3.5 py-2.5">Qty</th>
                <th className="px-3.5 py-2.5">Status</th>
                <th className="px-3.5 py-2.5">Voltage</th>
                <th className="px-3.5 py-2.5">Interface</th>
                <th className="px-3.5 py-2.5">Purpose & Engineering Notes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {template.components.map((comp) => (
                <tr key={comp.id}>
                  <td className="px-3.5 py-3 font-semibold text-foreground">
                    {comp.name}
                  </td>
                  <td className="px-3.5 py-3 font-mono">{comp.quantityLabel}</td>
                  <td className="px-3.5 py-3">
                    <Badge
                      variant={comp.required ? "default" : "outline"}
                      size="sm"
                    >
                      {comp.required ? "Required" : "Optional"}
                    </Badge>
                  </td>
                  <td className="px-3.5 py-3 font-mono text-foreground">
                    {comp.operatingVoltage}
                  </td>
                  <td className="px-3.5 py-3 text-muted-foreground">
                    {comp.interfaceLabel}
                  </td>
                  <td className="px-3.5 py-3 text-muted-foreground">
                    <div>{comp.purpose}</div>
                    {comp.notes && (
                      <div className="mt-0.5 text-[11px] text-amber-600 dark:text-amber-400">
                        {comp.notes}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Dedicated Firmware Isolation Card */}
      <div className="rounded-2xl border border-border bg-card p-6 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <RiHardDrive2Line className="size-4 text-teal-600 dark:text-teal-400" />
            <h2 className="text-base font-semibold text-foreground">
              Dedicated Project Firmware: {template.firmware.displayName}
            </h2>
          </div>
          <code className="rounded-md bg-muted px-2.5 py-1 font-mono text-xs text-foreground">
            {template.firmware.artifactPattern}
          </code>
        </div>
        <ul className="mt-3 space-y-1.5 text-xs text-muted-foreground">
          {template.firmware.notes.map((note, idx) => (
            <li key={idx} className="flex items-start gap-2">
              <RiInformationLine className="mt-0.5 size-3.5 shrink-0 text-teal-500" />
              <span>{note}</span>
            </li>
          ))}
        </ul>
      </div>

      {/* Compatible ESP32 Boards Matrix */}
      <div className="rounded-2xl border border-border bg-card p-6 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-foreground">
              Compatible ESP32 Boards ({compatibleBoards.length})
            </h2>
            <p className="text-xs text-muted-foreground">
              Click any compatible board to start {template.name} with its conflict-free pinout pre-configured.
            </p>
          </div>
        </div>

        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {compatibleBoards.map((b) => (
            <div
              key={b.boardProfileId}
              className="flex flex-col justify-between rounded-xl border border-border bg-muted/20 p-4"
            >
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-foreground">
                      {b.boardSpec.manufacturer} {b.boardSpec.model}
                    </div>
                    <div className="font-mono text-[11px] text-muted-foreground">
                      {b.boardSpec.chip_variant} · {b.boardSpec.flash_size_mb}MB Flash
                    </div>
                  </div>
                  <Badge
                    variant={b.tier === "recommended" ? "success" : "info"}
                    size="sm"
                  >
                    {b.tier === "recommended" ? "Recommended" : "Compatible"}
                  </Badge>
                </div>
                <div className="mt-2 text-[11px] text-muted-foreground">
                  {b.safePinCount} safe digital GPIOs ·{" "}
                  {b.supportsOptionalDisplay ? "SPI + I2C OLED Ready" : "SPI + Buzzer"}
                </div>
              </div>

              {canManage && (
                <Button
                  size="sm"
                  variant="outline"
                  className="mt-3 w-full"
                  disabled={creating}
                  onClick={() => void handleStartQuickInstall(b.boardProfileId)}
                >
                  Build on {b.boardSpec.model}
                </Button>
              )}
            </div>
          ))}
        </div>

        {incompatibleBoards.length > 0 && (
          <div className="mt-5 rounded-xl border border-border/70 bg-muted/30 p-4">
            <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
              <RiAlertLine className="size-4 text-amber-500" />
              Excluded Catalog Boards ({incompatibleBoards.length})
            </div>
            <div className="mt-2 space-y-1.5 text-xs text-muted-foreground">
              {incompatibleBoards.map((ib) => (
                <div key={ib.boardProfileId}>
                  <strong className="text-foreground">
                    {ib.boardSpec.manufacturer} {ib.boardSpec.model}:
                  </strong>{" "}
                  {ib.reasons.join(" ")}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
