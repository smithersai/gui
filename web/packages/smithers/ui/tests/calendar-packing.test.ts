import { describe, expect, test } from "bun:test";
import { layoutTimedEvents } from "../src/calendar/layoutTimedEvents";
import type { CalendarEvent } from "../src/calendar/types";

const day = new Date(2026, 6, 27).getTime();
const at = (minute: number) => day + minute * 60_000;

function event(id: string, start: number, end?: number): CalendarEvent {
  return { id, title: id, start: at(start), ...(end === undefined ? {} : { end: at(end) }) };
}

type Booking = { event: CalendarEvent; slots: number[] };

// Each slot is identified by its first minute. Build the expected occupancy
// directly, without asking the layout which events overlap or how they snap.
const grid = [540, 570, 600, 630];
function bookings(): Booking[] {
  const choices: Booking[] = [];
  for (const [i, start] of grid.entries()) {
    choices.push({ event: event(`point-${start}`, start + 29), slots: [start] });
    for (let j = i; j < grid.length; j++) {
      const end = grid[j]! + 30;
      choices.push({ event: event(`${start}-${end}`, start, end), slots: grid.slice(i, j + 1) });
    }
  }
  return choices;
}

// Find connected slots by following bookings that occupy both. A Set iterator
// visits newly reached slots too. Peak simultaneous occupancy is a lower bound
// on the number of columns, and a collision-free layout at that bound is optimal.
function peakLoad(slot: number, occupants: Map<number, Booking[]>): number {
  const reached = new Set([slot]);
  let peak = 0;
  for (const minute of reached) {
    const here = occupants.get(minute)!;
    peak = Math.max(peak, here.length);
    for (const booking of here) {
      for (const other of booking.slots) reached.add(other);
    }
  }
  return peak;
}

describe("calendar week packing", () => {
  test("each overlap group uses exactly its peak load across all four-slot booking subsets", () => {
    // All 2^14 subsets of the ten contiguous intervals and four last-minute points.
    const choices = bookings();
    expect(choices).toHaveLength(14);
    for (let mask = 0; mask < 2 ** choices.length; mask++) {
      const selected = choices.filter((_, i) => (mask & (1 << i)) !== 0);
      const events = selected.map((booking) => booking.event);
      const label = events.map((event) => event.id).join(", ");
      const occupants = new Map(grid.map((slot) => [slot, selected.filter((b) => b.slots.includes(slot))]));
      const layout = layoutTimedEvents(events, day);
      const byId = new Map(layout.map((item) => [item.event.id, item]));
      expect(layout.length, label).toBe(selected.length);

      for (const { event, slots } of selected) {
        const item = byId.get(event.id);
        if (!item) throw new Error(`Missing ${event.id} in ${label}`);
        const { startMin, endMin, column, columns } = item;
        const first = slots[0]!;
        expect([startMin, endMin, columns], label).toEqual([first, slots.at(-1)! + 30, peakLoad(first, occupants)]);
        expect(Number.isInteger(column) && column >= 0 && column < columns, label).toBe(true);
      }
      for (const here of occupants.values()) {
        const columns = here.map(({ event }) => byId.get(event.id)!.column);
        expect(new Set(columns).size, label).toBe(here.length);
      }
    }
  });

  test("midnight separates touching groups and only a crossing event continues", () => {
    const events = [
      event("crossing", 1439, 1441),
      event("until", 1410, 1440),
      event("midnight", 1440),
      event("bridge", 1469, 1471),
      event("after", 1471, 1472),
      event("isolated", 1500, 1501),
    ];
    const rows = (anchor: number) =>
      layoutTimedEvents(events, anchor).map(({ event, segment, startMin, endMin, columns }) => [
        event.id,
        segment.continuesBefore,
        segment.continuesAfter,
        startMin,
        endMin,
        columns,
      ]);
    expect(rows(at(720))).toEqual([
      ["until", false, false, 1410, 1440, 2],
      ["crossing", false, true, 1410, 1440, 2],
    ]);
    // The 00:29–00:31 event joins two slots. The second inherits the first's
    // peak of three, even though "after" starts when "bridge" ends.
    expect(rows(at(1440 + 720))).toEqual([
      ["crossing", true, false, 0, 30, 3],
      ["midnight", false, false, 0, 30, 3],
      ["bridge", false, false, 0, 60, 3],
      ["after", false, false, 30, 60, 3],
      ["isolated", false, false, 60, 90, 1],
    ]);
  });
});
