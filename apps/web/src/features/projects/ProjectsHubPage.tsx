import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  RiArrowRightLine,
  RiCheckboxCircleLine,
  RiCpuLine,
  RiDeleteBinLine,
  RiEditLine,
  RiHardDrive2Line,
  RiLoader4Line,
  RiMore2Fill,
  RiPlayCircleLine,
  RiRfidLine,
  RiShieldCheckLine,
  RiTimeLine,
  RiToolsLine,
  RiUserFollowLine,
  RiWifiLine,
} from "@remixicon/react";
import { PROJECT_CATEGORY_LABELS } from "@homecoreos/shared";
import { toast } from "sonner";
import { apiFetch, invalidateApiCache } from "@/lib/api";
import { useLiveSync } from "@/lib/realtime/RealtimeProvider";
import { useEffectiveTimezone } from "@/lib/timezone";
import { PageHeroHeader } from "@/components/shared/PageHeroHeader";
import { Badge } from "@/components/reui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { cn } from "cn";
import type { FirmwareReleaseItem } from "@/features/types";
import type { ProjectRecord, TemplateCatalogSummary } from "./types";

export interface ProjectsHubPageProps {
  canManage: boolean;
  onNavigate: (path: string) => void;
}

type InstallationStatusLabel = "In Progress" | "Ready to Flash" | "Connecting" | "Completed";

function deriveInstallationStatus(project: ProjectRecord): {
  label: InstallationStatusLabel;
  variant: "success" | "warning" | "info" | "outline";
} {
  if (project.status !== "setup_in_progress") {
    return { label: "Completed", variant: "success" };
  }
  if (project.setup_step >= 6 || project.firmware_install_status === "installed") {
    return { label: "Connecting", variant: "info" };
  }
  if (project.setup_step >= 4) {
    return { label: "Ready to Flash", variant: "warning" };
  }
  return { label: "In Progress", variant: "outline" };
}

function formatLastUpdated(iso: string | null | undefined): string {
  if (!iso) return "Just now";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "Recently";
  const diffMin = Math.max(0, Math.round((Date.now() - ts) / 60_000));
  if (diffMin < 1) return "Just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.round(diffHr / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return new Date(ts).toLocaleDateString();
}

function ProjectCardArtwork({
  name,
  category,
  compact = false,
}: {
  name: string;
  category?: string;
  compact?: boolean;
}) {
  return (
    <div
      className={cn(
        "relative flex w-full min-w-0 items-center justify-between gap-3 overflow-hidden rounded-xl border border-border/70 bg-gradient-to-br from-teal-500/15 via-cyan-500/10 to-slate-500/5 px-4",
        compact ? "min-h-20 py-3" : "min-h-24 py-4"
      )}
    >
      <div className="z-10 flex min-w-0 flex-1 items-center gap-3">
        <div className="flex size-11 shrink-0 items-center justify-center rounded-xl border border-teal-500/30 bg-background/80 text-teal-600 shadow-xs dark:text-teal-400">
          <RiRfidLine className="size-6" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-semibold uppercase tracking-wider text-teal-700 dark:text-teal-300">
            {category || "Access Control & Attendance"}
          </div>
          <div className="truncate text-sm font-semibold text-foreground" title={name}>
            {name}
          </div>
        </div>
      </div>
      <div className="hidden shrink-0 items-center gap-1.5 text-teal-600/30 dark:text-teal-400/25 sm:flex">
        <RiCpuLine className="size-8" />
        <RiWifiLine className="size-6" />
      </div>
    </div>
  );
}

export function ProjectsHubPage({ canManage, onNavigate }: ProjectsHubPageProps) {
  const effectiveTimezone = useEffectiveTimezone();
  const [activeTab, setActiveTab] = useState<"my-projects" | "library">("my-projects");
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [templates, setTemplates] = useState<TemplateCatalogSummary[]>([]);
  const [accessReleases, setAccessReleases] = useState<FirmwareReleaseItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");

  // Project Details Modal state
  const [detailsTemplate, setDetailsTemplate] = useState<TemplateCatalogSummary | null>(null);
  const [installing, setInstalling] = useState(false);
  const installingRef = useRef(false);

  // Rename & Delete dialogs for My Projects
  const [renameTarget, setRenameTarget] = useState<ProjectRecord | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ProjectRecord | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadHub = useCallback(async () => {
    try {
      const [projRes, tplRes, fwRes] = await Promise.all([
        apiFetch<{ projects: ProjectRecord[] }>("/api/projects"),
        apiFetch<{ templates: TemplateCatalogSummary[] }>("/api/projects/templates"),
        apiFetch<{ releases: FirmwareReleaseItem[] }>("/api/firmware/releases").catch(() => ({
          releases: [] as FirmwareReleaseItem[],
        })),
      ]);
      setProjects(projRes.projects);
      setTemplates(tplRes.templates);
      setAccessReleases(
        (fwRes.releases ?? []).filter((r) => r.firmware_family === "homecoreos-access")
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load Projects.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadHub();
  }, [loadHub]);

  useLiveSync(loadHub, { kinds: ["project", "board"] });

  const filteredProjects = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        (p.template?.name ?? p.template_slug).toLowerCase().includes(q) ||
        (p.board?.board_model ?? p.selected_board_slug ?? "").toLowerCase().includes(q)
    );
  }, [projects, search]);

  const filteredTemplates = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return templates;
    return templates.filter(
      (tpl) =>
        tpl.name.toLowerCase().includes(q) ||
        tpl.tagline.toLowerCase().includes(q) ||
        tpl.shortDescription.toLowerCase().includes(q) ||
        tpl.components.some((c) => c.name.toLowerCase().includes(q))
    );
  }, [search, templates]);

  async function handleInstallProject(tpl: TemplateCatalogSummary) {
    if (!canManage) {
      toast.error("You do not have permission to install projects.");
      return;
    }
    if (installingRef.current) return;
    installingRef.current = true;
    setInstalling(true);
    try {
      const res = await apiFetch<{ project: ProjectRecord }>("/api/projects", {
        method: "POST",
        body: JSON.stringify({
          templateSlug: tpl.slug,
          name: tpl.defaultProjectName || "Attendly",
          timezone: effectiveTimezone || "UTC",
        }),
      });
      if (!res?.project?.id) {
        throw new Error("Server did not return a created project ID.");
      }
      invalidateApiCache("/api/projects");
      setDetailsTemplate(null);
      onNavigate(`/projects/${res.project.id}/setup`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not initialize project.");
    } finally {
      installingRef.current = false;
      setInstalling(false);
    }
  }

  async function handleRenameProject() {
    if (!renameTarget || !renameValue.trim()) return;
    setRenaming(true);
    try {
      await apiFetch(`/api/projects/${renameTarget.id}`, {
        method: "PATCH",
        body: JSON.stringify({ name: renameValue.trim() }),
      });
      invalidateApiCache("/api/projects");
      toast.success("Project renamed.");
      setRenameTarget(null);
      await loadHub();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not rename project.");
    } finally {
      setRenaming(false);
    }
  }

  async function handleDeleteProject() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await apiFetch(`/api/projects/${deleteTarget.id}`, { method: "DELETE" });
      invalidateApiCache("/api/projects");
      toast.success(`Deleted "${deleteTarget.name}".`);
      setDeleteTarget(null);
      await loadHub();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not delete project.");
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="w-full min-w-0 space-y-6 pb-10" data-testid="projects-hub-page">
      <PageHeroHeader
        tone="teal"
        ariaLabel="HomecoreOS Projects"
        title="Projects"
        subtitle="Install dedicated hardware projects on compatible ESP32 boards with guided pin setup, HomecoreOS-Access firmware flashing, and focused project workspaces."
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
        searchPlaceholder="Search your projects or Project Library..."
        searchAriaLabel="Search projects"
      />

      <Tabs
        value={activeTab}
        onValueChange={(val) => setActiveTab(val as "my-projects" | "library")}
        className="w-full min-w-0 space-y-6"
      >
        <TabsList className="grid h-auto min-h-9 w-full max-w-md grid-cols-2">
          <TabsTrigger
            value="my-projects"
            data-testid="tab-my-projects"
            className="min-w-0 px-2.5 py-1.5 text-xs sm:text-sm"
          >
            <span className="truncate">My Projects ({projects.length})</span>
          </TabsTrigger>
          <TabsTrigger
            value="library"
            data-testid="tab-project-library"
            className="min-w-0 px-2.5 py-1.5 text-xs sm:text-sm"
          >
            <span className="truncate">Project Library ({templates.length})</span>
          </TabsTrigger>
        </TabsList>

        {loading ? (
          <div className="flex items-center justify-center gap-2 rounded-2xl border border-border bg-card py-14 text-xs text-muted-foreground">
            <RiLoader4Line className="size-4 animate-spin" />
            Loading projects...
          </div>
        ) : (
          <>
            {/* Tab 1: My Projects */}
            <TabsContent value="my-projects" className="min-w-0 space-y-4">
              {filteredProjects.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-border bg-card/50 px-6 py-14 text-center">
                  <div className="flex size-12 items-center justify-center rounded-2xl bg-teal-500/10 text-teal-600 dark:text-teal-400">
                    <RiRfidLine className="size-6" />
                  </div>
                  <div className="min-w-0 space-y-1">
                    <h2 className="text-base font-semibold text-foreground">
                      No projects installed yet
                    </h2>
                    <p className="mx-auto max-w-md break-words text-xs text-muted-foreground">
                      Browse the Project Library to install Attendly – RFID Attendance Management
                      System on a compatible ESP32 board.
                    </p>
                  </div>
                  <Button size="sm" onClick={() => setActiveTab("library")}>
                    Browse Project Library
                    <RiArrowRightLine className="ml-1.5 size-3.5" />
                  </Button>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  {filteredProjects.map((proj) => {
                    const statusInfo = deriveInstallationStatus(proj);
                    const isCompleted = proj.status !== "setup_in_progress";
                    const boardLabel =
                      proj.board?.board_model ||
                      proj.selected_board_slug ||
                      "Board not selected yet";

                    return (
                      <div
                        key={proj.id}
                        data-testid={`my-project-card-${proj.id}`}
                        className="flex min-w-0 flex-col justify-between rounded-2xl border border-border bg-card p-4 shadow-xs transition-colors hover:border-foreground/20 sm:p-5"
                      >
                        <div className="min-w-0 space-y-4">
                          <ProjectCardArtwork
                            name={proj.name}
                            category={proj.template?.name ?? "Attendly"}
                            compact
                          />

                          <div className="flex min-w-0 items-start justify-between gap-3">
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex min-w-0 flex-wrap items-center gap-2">
                                <h3
                                  className="min-w-0 max-w-full truncate text-base font-semibold text-foreground"
                                  title={proj.name}
                                >
                                  {proj.name}
                                </h3>
                                <Badge variant={statusInfo.variant} size="sm" className="shrink-0">
                                  {statusInfo.label}
                                </Badge>
                              </div>
                              <p className="break-words text-xs text-muted-foreground">
                                {proj.template?.name ?? "Attendly"} —{" "}
                                {proj.template?.tagline ?? "RFID Attendance Management System"}
                              </p>
                            </div>

                            {canManage && (
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    className="size-8 shrink-0"
                                    aria-label={`More actions for ${proj.name}`}
                                  >
                                    <RiMore2Fill className="size-4" />
                                  </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                  <DropdownMenuItem
                                    onClick={() =>
                                      onNavigate(
                                        isCompleted
                                          ? `/projects/${proj.id}`
                                          : `/projects/${proj.id}/setup`
                                      )
                                    }
                                  >
                                    {isCompleted ? (
                                      <>
                                        <RiArrowRightLine className="mr-2 size-4" />
                                        Enter Project
                                      </>
                                    ) : (
                                      <>
                                        <RiPlayCircleLine className="mr-2 size-4" />
                                        Continue Setup
                                      </>
                                    )}
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    onClick={() => {
                                      setRenameTarget(proj);
                                      setRenameValue(proj.name);
                                    }}
                                  >
                                    <RiEditLine className="mr-2 size-4" />
                                    Rename Project
                                  </DropdownMenuItem>
                                  <DropdownMenuSeparator />
                                  <DropdownMenuItem
                                    className="text-destructive focus:text-destructive"
                                    onClick={() => setDeleteTarget(proj)}
                                  >
                                    <RiDeleteBinLine className="mr-2 size-4" />
                                    Delete Project
                                  </DropdownMenuItem>
                                </DropdownMenuContent>
                              </DropdownMenu>
                            )}
                          </div>

                          <div className="grid grid-cols-1 gap-2 rounded-xl border border-border/70 bg-muted/30 p-3 text-xs sm:grid-cols-2">
                            <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                              <RiCpuLine className="size-3.5 shrink-0" />
                              <span className="truncate" title={boardLabel}>
                                {boardLabel}
                              </span>
                            </div>
                            <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground sm:justify-end">
                              <RiTimeLine className="size-3.5 shrink-0" />
                              <span className="truncate">
                                Updated {formatLastUpdated(proj.updated_at)}
                              </span>
                            </div>
                          </div>
                        </div>

                        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3">
                          <span className="min-w-0 text-[11px] text-muted-foreground">
                            {isCompleted
                              ? proj.board?.status === "online"
                                ? "Board online"
                                : "Board offline"
                              : `Step ${Math.min(Math.max(proj.setup_step || 1, 1), 6)} of 6`}
                          </span>

                          {isCompleted ? (
                            <Button
                              size="sm"
                              className="shrink-0"
                              onClick={() => onNavigate(`/projects/${proj.id}`)}
                            >
                              Enter Project
                              <RiArrowRightLine className="ml-1.5 size-3.5" />
                            </Button>
                          ) : (
                            <Button
                              size="sm"
                              variant="default"
                              className="shrink-0"
                              onClick={() => onNavigate(`/projects/${proj.id}/setup`)}
                            >
                              Continue Setup
                              <RiPlayCircleLine className="ml-1.5 size-3.5" />
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </TabsContent>

            {/* Tab 2: Project Library */}
            <TabsContent value="library" className="min-w-0 space-y-4">
              {filteredTemplates.length === 0 ? (
                <div className="rounded-2xl border border-border bg-card p-10 text-center text-xs text-muted-foreground">
                  No published projects match your search.
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  {filteredTemplates.map((tpl) => {
                    const categoryLabel =
                      PROJECT_CATEGORY_LABELS[tpl.category] ?? tpl.category;
                    const requiredComponentsText = tpl.components
                      .filter((c) => c.required)
                      .map((c) => c.name)
                      .join(", ");
                    return (
                      <div
                        key={tpl.id}
                        role="button"
                        tabIndex={0}
                        data-testid={`library-project-card-${tpl.slug}`}
                        onClick={() => setDetailsTemplate(tpl)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setDetailsTemplate(tpl);
                          }
                        }}
                        className="group flex min-w-0 cursor-pointer flex-col justify-between rounded-2xl border border-border bg-card p-4 text-left shadow-xs transition-all hover:border-teal-500/50 hover:shadow-sm sm:p-5"
                      >
                        <div className="min-w-0 space-y-4">
                          <ProjectCardArtwork name={tpl.name} category={categoryLabel} />

                          <div className="min-w-0 space-y-1.5">
                            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                              <h3 className="min-w-0 break-words text-base font-semibold text-foreground group-hover:text-teal-600 dark:group-hover:text-teal-400">
                                {tpl.name}
                              </h3>
                              <Badge variant="outline" size="sm" className="max-w-full shrink-0">
                                <span className="truncate">{categoryLabel}</span>
                              </Badge>
                            </div>
                            <p className="break-words text-xs leading-relaxed text-muted-foreground">
                              {tpl.shortDescription}
                            </p>
                          </div>

                          <div className="grid grid-cols-1 gap-2.5 rounded-xl border border-border/70 bg-muted/30 p-3 text-xs">
                            <div className="flex min-w-0 items-center justify-between gap-3">
                              <span className="shrink-0 text-muted-foreground">
                                Compatible Boards
                              </span>
                              <span className="min-w-0 truncate text-right font-medium text-foreground">
                                {tpl.compatibleBoardCount} ESP32 boards
                              </span>
                            </div>
                            <div className="flex min-w-0 items-center justify-between gap-3">
                              <span className="shrink-0 text-muted-foreground">
                                Required Components
                              </span>
                              <span
                                className="min-w-0 truncate text-right font-medium text-foreground"
                                title={requiredComponentsText}
                              >
                                {requiredComponentsText}
                              </span>
                            </div>
                            <div className="flex min-w-0 items-center justify-between gap-3">
                              <span className="shrink-0 text-muted-foreground">
                                Dedicated Firmware
                              </span>
                              <Badge variant="info" size="sm" className="shrink-0">
                                HomecoreOS-Access
                              </Badge>
                            </div>
                          </div>
                        </div>

                        <div className="mt-4 flex items-center justify-end border-t border-border/70 pt-3">
                          <span className="inline-flex items-center text-xs font-medium text-teal-600 dark:text-teal-400">
                            View Project Details
                            <RiArrowRightLine className="ml-1 size-3.5" />
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </TabsContent>
          </>
        )}
      </Tabs>

      {/* Project Details Modal */}
      <Dialog
        open={Boolean(detailsTemplate)}
        onOpenChange={(open) => !open && setDetailsTemplate(null)}
      >
        <DialogContent
          className="flex max-h-[90dvh] w-[calc(100%-2rem)] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(calc(100%-2rem),42rem)]"
          data-testid="project-details-modal"
        >
          {detailsTemplate && (
            <>
              <DialogHeader className="shrink-0 border-b border-border/70 px-4 pt-4 pb-3 pr-12 sm:px-6 sm:pt-5 sm:pb-4">
                <DialogTitle className="break-words text-lg leading-snug">
                  {detailsTemplate.name}
                </DialogTitle>
                <DialogDescription className="break-words">
                  {detailsTemplate.tagline}
                </DialogDescription>
              </DialogHeader>

              <div
                className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4 sm:px-6"
                data-testid="project-details-modal-body"
              >
                <ProjectCardArtwork
                  name={detailsTemplate.name}
                  category={
                    PROJECT_CATEGORY_LABELS[detailsTemplate.category] ??
                    detailsTemplate.category
                  }
                />

                <p className="break-words text-xs leading-relaxed text-muted-foreground">
                  {detailsTemplate.shortDescription}
                </p>

                {/* Features & Capabilities */}
                <div className="min-w-0 space-y-2">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Features &amp; Capabilities
                  </h4>
                  <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {detailsTemplate.features.map((feat) => (
                      <li
                        key={feat.id}
                        className="flex min-w-0 items-start gap-2 text-xs text-foreground"
                      >
                        <RiCheckboxCircleLine className="mt-0.5 size-3.5 shrink-0 text-emerald-500" />
                        <span className="min-w-0 break-words">{feat.title}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                {/* Required Hardware Components */}
                <div className="min-w-0 space-y-2">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Required Hardware Components
                  </h4>
                  <div className="divide-y divide-border/70 rounded-xl border border-border">
                    {detailsTemplate.components.map((comp) => (
                      <div
                        key={comp.id}
                        className="flex min-w-0 flex-col gap-2 px-3.5 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="break-words font-medium text-foreground">
                            {comp.name}
                          </div>
                          {comp.notes && (
                            <div className="break-words text-[11px] text-muted-foreground">
                              {comp.notes}
                            </div>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <Badge variant={comp.required ? "outline" : "secondary"} size="sm">
                            Qty {comp.quantity} · {comp.required ? "Required" : "Optional"}
                          </Badge>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Supported Boards */}
                <div className="min-w-0 space-y-2">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Supported Boards ({detailsTemplate.compatibleBoardCount})
                  </h4>
                  <div className="flex flex-wrap gap-1.5">
                    {detailsTemplate.compatibleBoards.slice(0, 12).map((b) => (
                      <Badge
                        key={b.boardProfileId}
                        variant="outline"
                        size="sm"
                        className="max-w-full"
                      >
                        <span className="truncate">
                          {b.manufacturer} {b.model}
                        </span>
                      </Badge>
                    ))}
                    {detailsTemplate.compatibleBoards.length > 12 && (
                      <Badge variant="secondary" size="sm">
                        +{detailsTemplate.compatibleBoards.length - 12} more
                      </Badge>
                    )}
                  </div>
                </div>

                {/* Available Firmware Versions */}
                <div className="min-w-0 space-y-2">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Available Firmware (HomecoreOS-Access)
                  </h4>
                  {accessReleases.length > 0 ? (
                    <div className="flex flex-wrap gap-2">
                      {accessReleases.slice(0, 5).map((rel) => (
                        <Badge key={rel.id} variant="info" size="sm" className="max-w-full">
                          <span className="truncate">
                            v{rel.version} ({rel.channel})
                          </span>
                        </Badge>
                      ))}
                    </div>
                  ) : (
                    <p className="break-words text-xs text-muted-foreground">
                      Dedicated <span className="font-medium text-foreground">HomecoreOS-Access</span>{" "}
                      firmware is selected automatically during setup for your chosen ESP32 board.
                    </p>
                  )}
                </div>

                {/* Hardware Requirements & Wiring Overview */}
                <div className="min-w-0 space-y-1.5 rounded-xl border border-border/70 bg-muted/30 p-3.5 text-xs">
                  <div className="flex items-center gap-1.5 font-semibold text-foreground">
                    <RiToolsLine className="size-3.5 shrink-0" />
                    <span className="break-words">Hardware Requirements &amp; Wiring Overview</span>
                  </div>
                  <p className="break-words text-muted-foreground">
                    Requires an ESP32 board with Wi-Fi, SPI bus (RC522 RFID reader at 3.3V — never
                    5V), and 1 digital output for the feedback buzzer. Optional I2C OLED display is
                    supported on boards with spare I2C pins. Exact board-specific GPIO assignments
                    and SVG wiring instructions are generated during Step 3 of Setup.
                  </p>
                </div>
              </div>

              <DialogFooter className="mx-0 mb-0 shrink-0 gap-2 rounded-b-xl border-t border-border/70 bg-muted/50 px-4 py-3 sm:px-6 sm:py-3.5">
                <Button
                  variant="outline"
                  className="w-full sm:w-auto"
                  onClick={() => setDetailsTemplate(null)}
                >
                  Close
                </Button>
                <Button
                  disabled={!canManage || installing}
                  className="w-full sm:w-auto"
                  onClick={() => void handleInstallProject(detailsTemplate)}
                  data-testid="install-project-btn"
                >
                  {installing ? (
                    <>
                      <RiLoader4Line className="mr-1.5 size-4 animate-spin" />
                      Initializing...
                    </>
                  ) : (
                    <>
                      Install Project
                      <RiArrowRightLine className="ml-1.5 size-4" />
                    </>
                  )}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Rename Project Dialog */}
      <Dialog
        open={Boolean(renameTarget)}
        onOpenChange={(open) => !open && setRenameTarget(null)}
      >
        <DialogContent className="w-[calc(100%-2rem)] max-w-[calc(100%-2rem)] sm:max-w-[min(calc(100%-2rem),28rem)]">
          <form
            className="grid grid-cols-[minmax(0,1fr)] gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              void handleRenameProject();
            }}
          >
            <DialogHeader>
              <DialogTitle>Rename Project</DialogTitle>
              <DialogDescription className="break-words">
                Update the display name for this project instance. Your project ID, board
                assignment, users, and attendance records remain unchanged.
              </DialogDescription>
            </DialogHeader>
            <Input
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              maxLength={120}
              placeholder="Project name"
            />
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                className="w-full sm:w-auto"
                onClick={() => setRenameTarget(null)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                className="w-full sm:w-auto"
                disabled={renaming || !renameValue.trim()}
              >
                {renaming ? "Saving..." : "Save Name"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Project Confirmation */}
      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="break-words">
              Delete &ldquo;{deleteTarget?.name}&rdquo;?
            </AlertDialogTitle>
            <AlertDialogDescription className="break-words">
              This permanently removes the project instance and its associated attendance records,
              registered users, and RFID card assignments. This action does not erase your ESP32
              board firmware.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleting}
              onClick={() => void handleDeleteProject()}
            >
              {deleting ? "Deleting..." : "Delete Project"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/**
 * Legacy route shim: redirects `/projects/templates/:slug` back to the unified Projects page.
 */
export function ProjectTemplateDetailPage({
  onNavigate,
}: {
  slug: string;
  canManage: boolean;
  onNavigate: (path: string) => void;
}) {
  useEffect(() => {
    onNavigate("/projects");
  }, [onNavigate]);
  return null;
}
