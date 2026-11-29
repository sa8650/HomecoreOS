import { useEffect, useState } from "react";
import {
  RiArrowRightLine,
  RiCheckboxCircleLine,
  RiCpuLine,
  RiFileCopyLine,
  RiLoader4Line,
  RiShieldCheckLine,
} from "@remixicon/react";
import {
  buildProjectBoardWiringPlan,
  type AttendlyDisplayType,
  type BoardProfileSpec,
  type ProjectPinConfig,
  type ProjectTemplateDefinition,
} from "@homecoreos/shared";
import { toast } from "sonner";
import { apiFetch, invalidateApiCache } from "@/lib/api";
import { UsbFlashWizard } from "@/components/firmware/UsbFlashWizard";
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
import { ProjectBoardWiringDiagram } from "./ProjectBoardWiringDiagram";
import type { TemplateCatalogSummary, TemplateEvaluatedBoard } from "./types";

export interface ReplaceBoardDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  projectName: string;
  template: ProjectTemplateDefinition;
  currentBoardModel: string | null;
  displayType: AttendlyDisplayType;
  canManage: boolean;
  onReplaced: () => void;
}

export function ReplaceBoardDialog({
  open,
  onOpenChange,
  projectId,
  projectName,
  template,
  currentBoardModel,
  displayType,
  canManage,
  onReplaced,
}: ReplaceBoardDialogProps) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [compatibleBoards, setCompatibleBoards] = useState<
    TemplateEvaluatedBoard[]
  >([]);
  const [selectedBoardId, setSelectedBoardId] = useState<string>("");
  const [stagedBoardInstanceId, setStagedBoardInstanceId] = useState<
    string | null
  >(null);
  const [stagedBoardSpec, setStagedBoardSpec] =
    useState<BoardProfileSpec | null>(null);
  const [stagedPins, setStagedPins] = useState<ProjectPinConfig>({});
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setStep(1);
    setStagedBoardInstanceId(null);
    setPairingCode(null);

    let cancelled = false;
    async function loadBoards() {
      try {
        const res = await apiFetch<{
          template: TemplateCatalogSummary;
          compatibleBoards: TemplateEvaluatedBoard[];
        }>(`/api/projects/templates/${template.slug}`);
        if (!cancelled) {
          setCompatibleBoards(res.compatibleBoards);
          if (res.compatibleBoards[0]) {
            setSelectedBoardId(res.compatibleBoards[0].boardProfileId);
          }
        }
      } catch {
        // handled silently
      }
    }
    void loadBoards();
    return () => {
      cancelled = true;
    };
  }, [open, template.slug]);

  async function handleStageReplacementBoard() {
    if (!selectedBoardId) return;
    setBusy(true);
    try {
      const res = await apiFetch<{
        stagingBoard: { id: string; board_model: string };
        proposedPinConfig: ProjectPinConfig;
        stagingBoardSpec: BoardProfileSpec;
      }>(`/api/projects/${projectId}/replace-board/start`, {
        method: "POST",
        body: JSON.stringify({
          newBoardProfileId: selectedBoardId,
          displayType,
        }),
      });
      setStagedBoardInstanceId(res.stagingBoard.id);
      setStagedBoardSpec(res.stagingBoardSpec);
      setStagedPins(res.proposedPinConfig);
      setStep(2);
      toast.success(
        `Staged replacement board (${res.stagingBoard.board_model}). All employees, RFID cards, and attendance records remain intact.`
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not stage replacement board."
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleIssueReplacementPairingCode() {
    if (!stagedBoardInstanceId) return;
    setBusy(true);
    try {
      const res = await apiFetch<{ code: string }>(
        `/api/projects/${projectId}/pairing-code`,
        {
          method: "POST",
          body: JSON.stringify({ target: "replacement" }),
        }
      );
      setPairingCode(res.code);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not generate pairing code."
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleCommitReplacement() {
    setBusy(true);
    try {
      await apiFetch(`/api/projects/${projectId}/replace-board/commit`, {
        method: "POST",
        body: JSON.stringify({
          pinConfig: stagedPins,
          displayType,
        }),
      });
      invalidateApiCache("/api/projects", "/api/board-instances");
      toast.success(
        "Replacement ESP32 board activated! Previous board credentials have been safely revoked."
      );
      onReplaced();
      onOpenChange(false);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not commit board replacement."
      );
    } finally {
      setBusy(false);
    }
  }

  const wiringPlan =
    stagedBoardSpec &&
    buildProjectBoardWiringPlan(
      stagedBoardSpec,
      template,
      stagedPins,
      displayType
    );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Replace ESP32 Board — {projectName}</DialogTitle>
          <DialogDescription>
            Swap a damaged or upgraded ESP32 board without losing any employees, RFID cards, attendance history, schedules, or reports.
            {currentBoardModel ? ` Current board: ${currentBoardModel}.` : ""}
          </DialogDescription>
        </DialogHeader>

        {/* Step Indicator */}
        <div className="flex items-center gap-2 border-y border-border py-2.5 text-xs">
          <Badge variant={step === 1 ? "default" : "outline"} size="sm">
            1. Select Replacement Board
          </Badge>
          <span className="text-muted-foreground">→</span>
          <Badge variant={step === 2 ? "default" : "outline"} size="sm">
            2. Rewire & Flash HomecoreOS-Access
          </Badge>
          <span className="text-muted-foreground">→</span>
          <Badge variant={step === 3 ? "default" : "outline"} size="sm">
            3. Pair & Cutover
          </Badge>
        </div>

        {step === 1 && (
          <div className="space-y-4 py-2">
            <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-900 dark:text-emerald-200">
              <div className="flex items-center gap-2 font-semibold">
                <RiShieldCheckLine className="size-4 shrink-0" />
                Zero Data Loss Hardware Swap
              </div>
              <p className="mt-1">
                You may select the exact same ESP32 model or switch to any other compatible Wi-Fi ESP32 board (for example, migrating from ESP32-DevKitC V4 to Seeed XIAO ESP32S3). Pin mappings update automatically.
              </p>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-foreground">
                Replacement ESP32 Board Model
              </label>
              <select
                value={selectedBoardId}
                onChange={(e) => setSelectedBoardId(e.target.value)}
                className="h-10 w-full rounded-md border border-input bg-background px-3 text-xs text-foreground"
              >
                {compatibleBoards.map((b) => (
                  <option key={b.boardProfileId} value={b.boardProfileId}>
                    {b.boardSpec.manufacturer} {b.boardSpec.model} (
                    {b.boardSpec.chip_variant} · {b.safePinCount} safe GPIOs)
                  </option>
                ))}
              </select>
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button
                disabled={!selectedBoardId || busy || !canManage}
                onClick={() => void handleStageReplacementBoard()}
              >
                {busy ? (
                  <>
                    <RiLoader4Line className="mr-1.5 size-4 animate-spin" />
                    Staging...
                  </>
                ) : (
                  <>
                    Stage Replacement Board
                    <RiArrowRightLine className="ml-1.5 size-4" />
                  </>
                )}
              </Button>
            </DialogFooter>
          </div>
        )}

        {step === 2 && stagedBoardSpec && wiringPlan && (
          <div className="space-y-4 py-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
              <RiCpuLine className="size-4 text-teal-500" />
              Replacement Wiring & USB Flash ({stagedBoardSpec.manufacturer}{" "}
              {stagedBoardSpec.model})
            </div>

            <ProjectBoardWiringDiagram
              boardSpec={stagedBoardSpec}
              wiringPlan={wiringPlan}
              compact
            />

            <div className="rounded-xl border border-border bg-muted/15 p-4">
              <div className="mb-2 text-xs font-semibold text-foreground">
                Flash HomecoreOS-Access to Replacement Board (or Skip if Pre-Flashed)
              </div>
              <UsbFlashWizard
                canManage={canManage}
                firmwareFamily="homecoreos-access"
                initialBoardSlug={stagedBoardSpec.slug}
                boardInstanceId={stagedBoardInstanceId ?? undefined}
                projectId={projectId}
                onContinueToSetup={() => setStep(3)}
                onBack={() => setStep(1)}
              />
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={() => setStep(1)}>
                Back
              </Button>
              <Button onClick={() => setStep(3)}>
                Continue to Pairing & Cutover
                <RiArrowRightLine className="ml-1.5 size-4" />
              </Button>
            </DialogFooter>
          </div>
        )}

        {step === 3 && (
          <div className="space-y-4 py-2">
            <div className="rounded-xl border border-border bg-muted/20 p-4 text-center">
              <p className="mb-3 text-xs text-muted-foreground">
                Issue a 6-digit pairing code for the replacement board and enter it in the board&apos;s setup portal (or pair via BLE), then click{" "}
                <strong>Activate Replacement Board</strong> to retire the old board&apos;s credentials.
              </p>

              {pairingCode ? (
                <div className="space-y-2">
                  <div className="font-mono text-3xl font-bold tracking-[0.25em] text-foreground">
                    {pairingCode}
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      void navigator.clipboard?.writeText(pairingCode);
                      toast.success("Copied replacement pairing code.");
                    }}
                  >
                    <RiFileCopyLine className="mr-1.5 size-3.5" />
                    Copy Pairing Code
                  </Button>
                </div>
              ) : (
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => void handleIssueReplacementPairingCode()}
                >
                  Generate Replacement Pairing Code
                </Button>
              )}
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={() => setStep(2)}>
                Back
              </Button>
              <Button
                disabled={busy || !canManage}
                onClick={() => void handleCommitReplacement()}
              >
                <RiCheckboxCircleLine className="mr-1.5 size-4" />
                {busy
                  ? "Activating Replacement..."
                  : "Activate Replacement Board"}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
