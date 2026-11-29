import { useEffect, useMemo, useRef, useState } from "react";
import { RiLoader4Line } from "@remixicon/react";
import {
  ATTENDLY_PROJECT_TEMPLATE,
  buildGpioPinSelectorModel,
  normalizeProjectPinConfig,
  validateProjectPinAssignments,
  type AttendlyDisplayType,
  type AttendlyPinRole,
  type BoardProfileSpec,
  type GpioPinUsage,
  type PinOperationRequirement,
  type ProjectPinConfig,
} from "@homecoreos/shared";
import { GpioPinPicker } from "@/components/hardware/GpioPinPicker";
import { StatusAlert } from "@/components/shared/AppUi";
import type { PinSelection } from "@/lib/board-pin-helpers";
import type { BoardProfileItem } from "@/features/types";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export type ProjectPinFieldKey = AttendlyPinRole;

export interface ProjectPinFieldMeta {
  key: ProjectPinFieldKey;
  label: string;
  componentName: string;
  requirement: PinOperationRequirement;
  optional?: boolean;
}

const ATTENDLY_FIELD_LABELS: Record<AttendlyPinRole, string> = {
  rc522_sck: "RC522 SCK (SPI Clock)",
  rc522_mosi: "RC522 MOSI (SPI Data Out)",
  rc522_miso: "RC522 MISO (SPI Data In)",
  rc522_cs: "RC522 SDA / CS (Chip Select)",
  rc522_rst: "RC522 RST (Reset)",
  buzzer: "Piezo Buzzer (PWM / Signal)",
  display_sda: "OLED / LCD SDA (I2C Data)",
  display_scl: "OLED / LCD SCL (I2C Clock)",
};

/**
 * Derived directly from the shared Attendly template (`ATTENDLY_PROJECT_TEMPLATE.pinRoles`)
 * so canonical pin keys and GPIO capability requirements (e.g. buzzer `pwm`) stay in a
 * single source of truth across UI, validation, wiring diagram, and Worker APIs.
 */
export const ATTENDLY_PIN_FIELDS: ProjectPinFieldMeta[] =
  ATTENDLY_PROJECT_TEMPLATE.pinRoles.map((roleSpec) => {
    const key = roleSpec.role as AttendlyPinRole;
    return {
      key,
      label: ATTENDLY_FIELD_LABELS[key] ?? roleSpec.signalLabel,
      componentName: roleSpec.componentName,
      requirement: roleSpec.requirement,
      optional: !roleSpec.required,
    };
  });

export interface ProjectPinEditorModalProps {
  open: boolean;
  onClose: () => void;
  boardSpec: BoardProfileSpec;
  field: ProjectPinFieldMeta | null;
  pinConfig: ProjectPinConfig;
  displayType?: AttendlyDisplayType;
  onSavePin: (
    fieldKey: ProjectPinFieldKey,
    pin: number | null
  ) => Promise<boolean | void> | boolean | void;
}

/**
 * Reuses the existing HomecoreOS GpioPinPicker modal & shared pin-policy model
 * (`buildGpioPinSelectorModel` + `validateProjectPinAssignments`) so project pin
 * assignments follow the exact same safety, reserved-pin, flash-pin, capability,
 * and conflict rules as standard HomecoreOS devices, switches, and sensors.
 */
export function ProjectPinEditorModal({
  open,
  onClose,
  boardSpec,
  field,
  pinConfig,
  displayType = "none",
  onSavePin,
}: ProjectPinEditorModalProps) {
  const normalizedPinConfig = useMemo(
    () => normalizeProjectPinConfig(pinConfig, ATTENDLY_PROJECT_TEMPLATE),
    [pinConfig]
  );

  const currentValue = field ? normalizedPinConfig[field.key] : null;
  const currentValueRef = useRef<number | null | undefined>(currentValue);
  currentValueRef.current = currentValue;

  const [rawPin, setRawPin] = useState<string>(
    currentValue !== null && currentValue !== undefined ? String(currentValue) : ""
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const fieldKey = field?.key ?? null;

  // Initialize local draft pin & clear stale errors only when the modal opens or switches fields.
  // Never overwrite the user's selected pin or inline saveError if parent pinConfig updates or rolls back mid-save.
  useEffect(() => {
    if (!open || !fieldKey) return;
    const initial = currentValueRef.current;
    setRawPin(initial !== null && initial !== undefined ? String(initial) : "");
    setSaveError(null);
  }, [open, fieldKey]);

  const selection: PinSelection = useMemo(() => {
    if (!field) {
      return {
        model: null,
        board: undefined,
        usedPins: [],
        editing: null,
        entry: null,
        blocked: false,
      };
    }

    const usedPins: GpioPinUsage[] = [];
    for (const meta of ATTENDLY_PIN_FIELDS) {
      if (meta.optional && displayType === "none" && meta.key !== field.key) continue;
      const assigned = normalizedPinConfig[meta.key];
      if (assigned === null || assigned === undefined) continue;
      usedPins.push({
        pin: assigned,
        entityKind: "device",
        id: meta.key,
        name: meta.label,
      });
    }

    const editing = { entityKind: "device" as const, id: field.key };
    const model = buildGpioPinSelectorModel({
      board: boardSpec,
      requirement: field.requirement,
      usedPins,
      editing,
      currentPin: normalizedPinConfig[field.key] ?? null,
    });

    const trimmed = rawPin.trim();
    const numeric = trimmed === "" ? null : Number(trimmed);
    const entry =
      numeric !== null && Number.isInteger(numeric)
        ? (model.entries.find((e) => e.pin === numeric) ?? null)
        : null;

    let blocked = false;
    let reason: string | undefined;
    if (trimmed !== "") {
      if (numeric === null || !Number.isInteger(numeric) || numeric < 0) {
        blocked = true;
        reason = "Enter a valid non-negative GPIO number.";
      } else if (!entry) {
        blocked = true;
        reason = `GPIO ${numeric} does not exist on ${boardSpec.manufacturer} ${boardSpec.model}.`;
      } else if (!entry.selectable) {
        blocked = true;
        reason = entry.explanation || `GPIO ${numeric} cannot be used for ${field.label}.`;
      } else {
        // Also verify board-header and template-level project pin rules so client & Worker agree.
        const effectiveDisplay: AttendlyDisplayType =
          field.optional && displayType === "none" ? "ssd1306_oled" : displayType;
        const candidateConfig: ProjectPinConfig = {
          ...normalizedPinConfig,
          [field.key]: numeric,
        };
        const projectCheck = validateProjectPinAssignments(
          boardSpec,
          ATTENDLY_PROJECT_TEMPLATE,
          candidateConfig,
          effectiveDisplay
        );
        const fieldIssue = projectCheck.errors.find((e) => e.role === field.key);
        if (fieldIssue) {
          blocked = true;
          reason = fieldIssue.message;
        }
      }
    } else if (!field.optional) {
      blocked = true;
      reason = `${field.label} requires a valid GPIO pin.`;
    }

    const boardStub = {
      id: boardSpec.id ?? boardSpec.slug,
      slug: boardSpec.slug,
      manufacturer: boardSpec.manufacturer,
      model: boardSpec.model,
      chip_family: boardSpec.chip_family,
    } as unknown as BoardProfileItem;

    return {
      model,
      board: boardStub,
      usedPins,
      editing,
      entry,
      blocked,
      reason,
    };
  }, [boardSpec, displayType, field, normalizedPinConfig, rawPin]);

  async function handleSave() {
    if (!field || selection.blocked || saving) return;
    const trimmed = rawPin.trim();
    const nextPin = trimmed === "" ? null : Number(trimmed);
    setSaving(true);
    setSaveError(null);
    try {
      const result = await onSavePin(field.key, nextPin);
      if (result === false) {
        setSaveError("Could not save pin assignment. Please try again.");
        return;
      }
      onClose();
    } catch (err) {
      setSaveError(
        err instanceof Error ? err.message : "Could not save pin assignment."
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={open && Boolean(field)}
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
    >
      <DialogContent
        className="flex max-h-[90dvh] w-[calc(100%-2rem)] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(calc(100%-2rem),42rem)]"
        data-testid="project-pin-editor-modal"
      >
        <DialogHeader className="shrink-0 border-b border-border/70 px-4 pt-4 pb-3 pr-12 sm:px-6 sm:pt-5 sm:pb-4">
          <DialogTitle className="break-words text-base leading-snug sm:text-lg">
            {field ? `Assign GPIO Pin — ${field.label}` : "Assign GPIO Pin"}
          </DialogTitle>
          <DialogDescription className="break-words">
            {field
              ? `${field.componentName} on ${boardSpec.manufacturer} ${boardSpec.model}. Flash, strapping, reserved, and conflicting pins are blocked automatically.`
              : ""}
          </DialogDescription>
        </DialogHeader>

        {field && (
          <div
            className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4 sm:px-6"
            data-testid="project-pin-editor-body"
          >
            {saveError && (
              <div role="alert" data-testid="pin-editor-error">
                <StatusAlert tone="danger">{saveError}</StatusAlert>
              </div>
            )}

            <GpioPinPicker
              id={`project-pin-${field.key}`}
              label={field.label}
              value={rawPin}
              onChange={(nextRaw) => {
                setRawPin(nextRaw);
                if (saveError) setSaveError(null);
              }}
              selection={selection}
              requirement={field.requirement}
              typeLabel={field.label}
              optional={field.optional}
            />
          </div>
        )}

        <DialogFooter className="mx-0 mb-0 shrink-0 gap-2 rounded-b-xl border-t border-border/70 bg-muted/50 px-4 py-3 sm:px-6 sm:py-3.5">
          <Button
            type="button"
            variant="outline"
            className="w-full sm:w-auto"
            disabled={saving}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="button"
            className="w-full sm:w-auto"
            disabled={!field || selection.blocked || saving}
            data-testid="save-pin-assignment-btn"
            onClick={() => void handleSave()}
          >
            {saving ? (
              <>
                <RiLoader4Line className="mr-1.5 size-4 animate-spin" />
                Saving...
              </>
            ) : (
              "Save Pin Assignment"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
