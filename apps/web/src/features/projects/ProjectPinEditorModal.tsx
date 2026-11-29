import { useMemo, useState } from "react";
import {
  buildGpioPinSelectorModel,
  type BoardProfileSpec,
  type GpioPinUsage,
  type PinOperationRequirement,
  type ProjectPinConfig,
} from "@homecoreos/shared";
import { GpioPinPicker } from "@/components/hardware/GpioPinPicker";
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

export type ProjectPinFieldKey = keyof ProjectPinConfig;

export interface ProjectPinFieldMeta {
  key: ProjectPinFieldKey;
  label: string;
  componentName: string;
  requirement: PinOperationRequirement;
  optional?: boolean;
}

export const ATTENDLY_PIN_FIELDS: ProjectPinFieldMeta[] = [
  { key: "rfidSck", label: "RC522 SCK (SPI Clock)", componentName: "RC522 RFID Reader", requirement: "digital_out" },
  { key: "rfidMosi", label: "RC522 MOSI (SPI Data Out)", componentName: "RC522 RFID Reader", requirement: "digital_out" },
  { key: "rfidMiso", label: "RC522 MISO (SPI Data In)", componentName: "RC522 RFID Reader", requirement: "digital_in" },
  { key: "rfidSda", label: "RC522 SDA / CS (Chip Select)", componentName: "RC522 RFID Reader", requirement: "digital_out" },
  { key: "rfidRst", label: "RC522 RST (Reset)", componentName: "RC522 RFID Reader", requirement: "digital_out" },
  { key: "buzzerPin", label: "Active Buzzer Signal", componentName: "Feedback Buzzer", requirement: "digital_out" },
  { key: "i2cSda", label: "OLED SDA (I2C Data)", componentName: "Optional OLED Display", requirement: "i2c", optional: true },
  { key: "i2cScl", label: "OLED SCL (I2C Clock)", componentName: "Optional OLED Display", requirement: "i2c", optional: true },
];

export interface ProjectPinEditorModalProps {
  open: boolean;
  onClose: () => void;
  boardSpec: BoardProfileSpec;
  field: ProjectPinFieldMeta | null;
  pinConfig: ProjectPinConfig;
  onSavePin: (fieldKey: ProjectPinFieldKey, pin: number | null) => void;
}

/**
 * Reuses the existing HomecoreOS GpioPinPicker modal & shared pin-policy model
 * (`buildGpioPinSelectorModel`) so project pin assignments follow the exact
 * same safety, reserved-pin, flash-pin, capability, and conflict rules as
 * standard HomecoreOS devices, switches, and sensors.
 */
export function ProjectPinEditorModal({
  open,
  onClose,
  boardSpec,
  field,
  pinConfig,
  onSavePin,
}: ProjectPinEditorModalProps) {
  const currentValue = field ? pinConfig[field.key] : null;
  const [rawPin, setRawPin] = useState<string>(
    currentValue !== null && currentValue !== undefined ? String(currentValue) : ""
  );

  // Sync raw input when modal opens for a different field
  const [lastFieldKey, setLastFieldKey] = useState<ProjectPinFieldKey | null>(null);
  if (field && field.key !== lastFieldKey) {
    setLastFieldKey(field.key);
    const nextVal = pinConfig[field.key];
    setRawPin(nextVal !== null && nextVal !== undefined ? String(nextVal) : "");
  }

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
      const assigned = pinConfig[meta.key];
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
      currentPin: pinConfig[field.key] ?? null,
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
  }, [boardSpec, field, pinConfig, rawPin]);

  function handleSave() {
    if (!field || selection.blocked) return;
    const trimmed = rawPin.trim();
    const nextPin = trimmed === "" ? null : Number(trimmed);
    onSavePin(field.key, nextPin);
    onClose();
  }

  return (
    <Dialog open={open && Boolean(field)} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-w-2xl" data-testid="project-pin-editor-modal">
        <DialogHeader>
          <DialogTitle>
            {field ? `Assign GPIO Pin — ${field.label}` : "Assign GPIO Pin"}
          </DialogTitle>
          <DialogDescription>
            {field
              ? `${field.componentName} on ${boardSpec.manufacturer} ${boardSpec.model}. Flash, strapping, reserved, and conflicting pins are blocked automatically.`
              : ""}
          </DialogDescription>
        </DialogHeader>

        {field && (
          <div className="max-h-[65vh] overflow-y-auto py-1">
            <GpioPinPicker
              id={`project-pin-${field.key}`}
              label={field.label}
              value={rawPin}
              onChange={setRawPin}
              selection={selection}
              requirement={field.requirement}
              typeLabel={field.label}
              optional={field.optional}
            />
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={!field || selection.blocked}
            onClick={handleSave}
          >
            Save Pin Assignment
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
