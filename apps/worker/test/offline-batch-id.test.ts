import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { deviceOfflineBatchSchema } from "../src/lib/project-scan-processor";

/**
 * Offline batch id contract between the firmware and the Worker.
 *
 * The field serial log showed `HTTP /api/device/project/offline-batch failed
 * (err=ESP_OK, status=400)`: the transport was healthy, but the firmware
 * formatted batch ids as 8-8-4-4-12 (40 characters) while the Worker
 * validates `batchId` with `z.string().uuid()`, which accepts only canonical
 * 8-4-4-4-12. `firmware/access/main/offline_batch_id.c` now emits real
 * UUID v4s; these tests pin both sides of that contract — every id the
 * firmware helper can produce must parse, and the legacy shape must not.
 */

/** Byte-for-byte mirror of firmware `hc_format_uuid_v4`: set the RFC 4122
 * version (4) and variant (10xx) bits, then format 8-4-4-4-12 lowercase. */
function firmwareStyleBatchId(): string {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** The exact shape the firmware used to emit: 8-8-4-4-12, 40 characters. */
function legacyBatchId(): string {
  const h = randomBytes(20).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 16)}-${h.slice(16, 20)}-${h.slice(20, 24)}-${h.slice(24, 36)}`;
}

const sampleEvent = {
  eventId: "evt-schema-1",
  cardUid: "55:66:77:88",
  clientRecordedAt: new Date().toISOString(),
  deviceSequence: 7,
  clockTrusted: true,
};

describe("Offline batch id schema contract", () => {
  it("accepts 1000 UUID v4 ids generated exactly like the firmware helper", () => {
    for (let i = 0; i < 1000; i++) {
      const batchId = firmwareStyleBatchId();
      expect(batchId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
      const parsed = deviceOfflineBatchSchema.safeParse({ batchId, events: [sampleEvent] });
      expect(parsed.success).toBe(true);
    }
  });

  it("accepts crypto.randomUUID() ids", () => {
    for (let i = 0; i < 100; i++) {
      const parsed = deviceOfflineBatchSchema.safeParse({
        batchId: randomUUID(),
        events: [sampleEvent],
      });
      expect(parsed.success).toBe(true);
    }
  });

  it("rejects the legacy 40-character 8-8-4-4-12 batch id (the field regression)", () => {
    for (let i = 0; i < 50; i++) {
      const batchId = legacyBatchId();
      expect(batchId).toHaveLength(40);
      const parsed = deviceOfflineBatchSchema.safeParse({ batchId, events: [sampleEvent] });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        // The diagnostics path the firmware now logs reads exactly this:
        // `details.fieldErrors.batchId` under the 400 error envelope.
        const batchIssue = parsed.error.issues.find((issue) => issue.path[0] === "batchId");
        expect(batchIssue).toBeDefined();
        expect(parsed.error.flatten().fieldErrors.batchId?.length).toBeGreaterThan(0);
      }
    }
  });

  it("still accepts the batch shapes used by the existing lifecycle suite", () => {
    for (const batchId of [
      "33333333-3333-4333-8333-333333333333",
      "77777777-7777-4777-8777-777777777777",
    ]) {
      expect(deviceOfflineBatchSchema.safeParse({ batchId, events: [sampleEvent] }).success).toBe(
        true
      );
    }
  });
});
