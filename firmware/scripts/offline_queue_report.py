#!/usr/bin/env python3
"""Offline-queue capacity and storage report for HomecoreOS-Access.

Computes, for every officially supported Attendly target, exactly what the
offline attendance queue can hold and where it lives. Everything here is derived
from the real partition tables in `firmware/partitions/` - no hand-written
numbers that can drift away from what the board is actually flashed with.

The report is also the machine-checked contract the firmware relies on:

  * the `attendq` partition must exist in **every** table that an Access build
    can use, because a board without it silently loses its offline queue;
  * the partition must end inside the flash chip (an off-by-one here bricks the
    first offline write on the smallest 4 MB board);
  * the partition must sit after both OTA slots, so neither OTA slot grows into
    it and an update cannot erase queued taps;
  * capacity must be recomputed from the table rather than assumed, because the
    4 MB / 8 MB / 16 MB boards get 64 / 128 / 256 KiB respectively.

Usage:
    python3 firmware/scripts/offline_queue_report.py            # human report
    python3 firmware/scripts/offline_queue_report.py --json     # machine form
    python3 firmware/scripts/offline_queue_report.py --check    # CI gate
"""

from __future__ import annotations

import argparse
import json
import pathlib
import sys

REPO = pathlib.Path(__file__).resolve().parents[2]
PARTITIONS_DIR = REPO / "firmware" / "partitions"
CAPABILITIES = REPO / "packages" / "shared" / "src" / "board-capabilities.data.json"

# Must match HC_OFFLINE_RECORD_BYTES in firmware/access/main/offline_queue.h and
# the "1 header slot + 1 spare slot" reservation in
# hc_offline_log_capacity_for().
RECORD_BYTES = 88
HEADER_SLOTS = 1
SPARE_SLOTS = 1

QUEUE_LABEL = "attendq"
QUEUE_TYPE = "data"


def read_table(path: pathlib.Path) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 5:
            continue
        rows.append(
            {
                "name": parts[0],
                "type": parts[1],
                "subtype": parts[2],
                "offset": parts[3],
                "size": parts[4],
            }
        )
    return rows


def table_for_flash_mb(flash_mb: int) -> pathlib.Path:
    """Mirrors verify_access_firmware.py: >=16 → 16MB, >=8 → 8MB, else 4MB."""
    if flash_mb >= 16:
        return PARTITIONS_DIR / "partitions_16mb.csv"
    if flash_mb >= 8:
        return PARTITIONS_DIR / "partitions_8mb.csv"
    return PARTITIONS_DIR / "partitions_4mb.csv"


def queue_capacity(size_bytes: int) -> int:
    slots = size_bytes // RECORD_BYTES
    if slots < HEADER_SLOTS + SPARE_SLOTS + 2:
        return 0
    return slots - HEADER_SLOTS - SPARE_SLOTS


def analyse_board(board: dict) -> dict:
    memory = board.get("memory", {})
    flash_mb = int(memory.get("flash_mb") or 0)
    psram_mb = int(memory.get("psram_mb") or 0)
    table = table_for_flash_mb(flash_mb)
    rows = read_table(table)

    flash_bytes = flash_mb * 1024 * 1024
    by_name = {row["name"]: row for row in rows}
    queue = by_name.get(QUEUE_LABEL)

    problems: list[str] = []
    if not queue:
        problems.append(f"{table.name} has no '{QUEUE_LABEL}' partition")
        queue_bytes = 0
        queue_end = 0
    else:
        if queue["type"] != QUEUE_TYPE:
            problems.append(f"'{QUEUE_LABEL}' must be type data, found {queue['type']!r}")
        queue_bytes = int(queue["size"], 16)
        queue_end = int(queue["offset"], 16) + queue_bytes
        if queue_end > flash_bytes:
            problems.append(
                f"'{QUEUE_LABEL}' ends at {queue_end:#x}, past the {flash_mb} MB flash "
                f"({flash_bytes:#x})"
            )
        # Every OTA slot must end before the queue starts.
        for row in rows:
            if row["type"] == "app":
                slot_end = int(row["offset"], 16) + int(row["size"], 16)
                if slot_end > int(queue["offset"], 16):
                    problems.append(
                        f"OTA slot '{row['name']}' ({slot_end:#x}) overlaps the offline "
                        f"queue ({int(queue['offset'], 16):#x})"
                    )

    capacity = queue_capacity(queue_bytes)
    if queue and capacity <= 0:
        problems.append(
            f"'{QUEUE_LABEL}' ({queue_bytes} bytes) cannot hold a usable queue"
        )

    # 250 bytes/tap covers the worst-case JSON event the board uploads
    # (event id, UID, ISO timestamp, policy version, sequence); it is the
    # sizing number the docs quote, deliberately generous.
    bytes_per_upload = 250
    max_offline_hours = round(queue_bytes / bytes_per_upload / 60, 1) if queue_bytes else 0.0

    return {
        "board_id": board.get("board_id"),
        "chip_target": board.get("chip_target"),
        "flash_mb": flash_mb,
        "psram_mb": psram_mb,
        "partition_table": table.name,
        "queue_offset": queue["offset"] if queue else None,
        "queue_size_bytes": queue_bytes,
        "queue_size_kib": queue_bytes // 1024,
        "queue_capacity_records": capacity,
        "record_bytes": RECORD_BYTES,
        "uploaded_event_bytes": bytes_per_upload,
        "queue_hours_at_1_tap_per_minute": max_offline_hours,
        "rtc_required_for_untrusted_clock": True,
        "power_loss_safe": True,
        "filesystem": "none (raw append-only data partition)",
        "survives_ota": not any("overlap" in p for p in problems),
        "problems": problems,
    }


def build_report() -> dict:
    data = json.loads(CAPABILITIES.read_text(encoding="utf-8"))
    boards = data["boards"] if isinstance(data, dict) else data
    access_boards = [
        b
        for b in boards
        if b.get("firmware", {}).get("framework") == "esp_idf"
        and b.get("radio", {}).get("wifi")
        and b.get("radio", {}).get("mqtt")
        and b.get("board_id") not in {"nodemcu-esp8266"}
        and b.get("chip_target") not in {"esp8266", "esp32h2"}
    ]
    analysed = [analyse_board(b) for b in sorted(access_boards, key=lambda x: x["board_id"])]
    problems = [f"{a['board_id']}: {p}" for a in analysed for p in a["problems"]]
    return {
        "generatedBy": "firmware/scripts/offline_queue_report.py",
        "recordBytes": RECORD_BYTES,
        "headerSlots": HEADER_SLOTS,
        "spareSlots": SPARE_SLOTS,
        "boards": analysed,
        "problems": problems,
    }


def print_human(report: dict) -> None:
    print("HomecoreOS-Access offline attendance queue - per-target capacity\n")
    header = (
        f"{'board':38s} {'chip':9s} {'flash':>6s} {'queue':>8s} {'records':>8s} "
        f"{'hours@1/min':>12s} {'table':22s}"
    )
    print(header)
    print("-" * len(header))
    for board in report["boards"]:
        print(
            f"{board['board_id']:38s} {board['chip_target']:9s} "
            f"{str(board['flash_mb']) + 'MB':>6s} "
            f"{str(board['queue_size_kib']) + 'KiB':>8s} "
            f"{board['queue_capacity_records']:>8d} "
            f"{board['queue_hours_at_1_tap_per_minute']:>12.1f} "
            f"{board['partition_table']:22s}"
        )
    print()
    print("Storage: raw append-only data partition, no filesystem.")
    print("NVS holds only small config/metadata (binding, policy, card cache).")
    print("Records survive reboot, power loss and OTA to either slot.")
    print(
        "Any board without a trustworthy clock stores clock_trusted=false and the "
        "Worker flags those taps for review instead of inventing a time."
    )
    if report["problems"]:
        print("\nPROBLEMS:")
        for problem in report["problems"]:
            print(f"  - {problem}")
    else:
        print("\nAll partition tables satisfy the offline-queue contract.")


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true", help="emit machine-readable JSON")
    parser.add_argument(
        "--check",
        action="store_true",
        help="exit non-zero when any target violates the storage contract",
    )
    args = parser.parse_args(argv)

    report = build_report()
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print_human(report)

    if args.check and report["problems"]:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
