import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { daySegment, type DaySegment } from "../src/calendar/dateUtils";
import { layoutTimedEvents } from "../src/calendar/layoutTimedEvents";

// Index by elapsed half-hour, with each entry giving that instant's wall-clock
// minute. Los Angeles skips 02:00/02:30 in March and repeats 01:00/01:30 in November.
const ordinary = Array.from({ length: 48 }, (_, i) => 30 * i);
const transitions = [
  {
    date: "2026-03-08",
    midnight: Date.parse("2026-03-08T00:00:00-08:00"),
    wall: ordinary.filter((minute) => minute !== 120 && minute !== 150),
  },
  {
    date: "2026-11-01",
    midnight: Date.parse("2026-11-01T00:00:00-07:00"),
    wall: [...ordinary.slice(0, 4), 60, 90, ...ordinary.slice(4)],
  },
];

// Expand an event into elapsed half-hours, then keep only cells in this day.
// A missing or non-later end marks a point, so just its start must be visible.
function model(wall: number[], start: number, end?: number): DaySegment | undefined {
  const duration = (end ?? start) - start;
  const cells = Array.from({ length: Math.max(1, duration) }, (_, i) => start + i);
  const visible = cells.filter((i) => wall[i] !== undefined);
  if (visible.length === 0) return undefined;
  const first = visible[0]!;
  const last = visible.at(-1)!;
  return {
    startMin: wall[first]!,
    endMin: duration > 0 ? (wall[last + 1] ?? 1440) : wall[first]!,
    continuesBefore: first !== cells[0],
    continuesAfter: last !== cells.at(-1),
  };
}

describe("calendar segments on daylight-saving days", () => {
  let previousTz: string | undefined;
  beforeAll(() => {
    previousTz = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
  });
  afterAll(() => {
    if (previousTz === undefined) delete process.env.TZ;
    else process.env.TZ = previousTz;
  });

  for (const { date, midnight, wall } of transitions) {
    test(`${date} clips every half-hour endpoint pair to local midnight`, () => {
      const at = (i: number) => midnight + i * 30 * 60_000;
      // From 30 minutes before this midnight through 30 minutes after the next.
      const endpoints = Array.from({ length: wall.length + 3 }, (_, i) => i - 1);
      const ends = [...endpoints, undefined];
      for (const start of endpoints) {
        for (const end of ends) {
          const event = {
            id: "event",
            title: "event",
            start: at(start),
            ...(end === undefined ? {} : { end: at(end) }),
          };
          expect(daySegment(event, at(24)), `elapsed half-hours: ${start} to ${end}`).toEqual(model(wall, start, end));
        }
      }
    });
  }

  test("separate instants in the repeated hour compete for the same displayed slot", () => {
    const first = Date.parse("2026-11-01T01:10:00-07:00");
    const second = Date.parse("2026-11-01T01:10:00-08:00");
    const layout = layoutTimedEvents(
      [
        { id: "second", title: "Breakfast", start: second },
        { id: "first", title: "Wake up", start: first },
      ],
      second,
    );
    expect(
      layout.map(({ event, startMin, endMin, column, columns }) => [event.id, startMin, endMin, column, columns]),
    ).toEqual([
      ["first", 60, 90, 0, 2],
      ["second", 60, 90, 1, 2],
    ]);
  });
});
