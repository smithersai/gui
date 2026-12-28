import { describe, expect, test } from "bun:test";
import {
  decideRoute, DEFAULT_PREFERENCES, judgeServed, LIMITS, PHASES, ROLES, suggestRoles,
  type Availability, type Binding, type CatalogEntry, type Decision, type ExactRoute,
  type OpaqueEntry, type RolePolicy, type RouteRequest, type ServiceEntry, type ServiceEvidence,
} from "../src/routing.ts";

const NOW = 1_000_000;
const HOME: Binding = {
  account: "acct-a", payer: "payer-a", permissionScope: "repo-write",
  retention: "zero-days", destination: "north.test",
};
const AWAY: Binding = { ...HOME, account: "acct-b", destination: "south.test" };
const ALL = ["coordinate", "edit", "interface", "review"];
const freshness = { evidenceMaxAgeMs: 1_000, availabilityMaxAgeMs: 100 };
const STATES = ["ready", "down", "cooling", "unknown"] as const;

const at = (state: Availability["state"], until = NOW + 50): Availability =>
  state === "cooling"
    ? { state, cause: "quota", until, observedAt: NOW }
    : { state, observedAt: NOW };

const prove = (entry: Pick<ServiceEntry, "model" | "binding">): ServiceEvidence => ({
  model: entry.model, account: entry.binding.account, destination: entry.binding.destination,
  efforts: ["low", "high"], defaultEffort: "low", observedAt: NOW,
});

function service(id: string, over: Partial<ServiceEntry> = {}): ServiceEntry {
  const base: Omit<ServiceEntry, "evidence"> = {
    kind: "service", id, vendor: "north", family: "pine", model: "pine-1", version: [1],
    capabilities: ALL, fast: false, binding: HOME, availability: at("ready"), ...over,
  };
  return { ...base, evidence: over.evidence === undefined ? prove(base) : over.evidence };
}
const south = (over: Partial<ServiceEntry> = {}) =>
  service("alternate", { vendor: "south", family: "reef", model: "reef-1", binding: AWAY, ...over });
const opaque: OpaqueEntry = {
  kind: "opaque", id: "harness", capabilities: ALL, binding: HOME, availability: at("ready"),
};

const route = (entry: ServiceEntry, effort = "high"): ExactRoute => ({
  routeId: entry.id, vendor: entry.vendor, family: entry.family, model: entry.model,
  effort, binding: entry.binding,
});
const PRIMARY = route(service("primary"));
const ALTERNATE = route(south());
const PIN = { kind: "pin", vendor: "north", model: "pine-1", effort: "high" } as const;

const policy = (over: Partial<RolePolicy> = {}): RolePolicy => ({
  role: "builder",
  selection: {
    kind: "family", vendor: "north", family: "pine", effort: { from: "exact", effort: "high" },
  },
  clientDefaultEffort: null,
  needs: [],
  boundary: {
    payer: "payer-a", permissionScope: "repo-write", retention: "zero-days",
    accounts: ["acct-a", "acct-b"], destinations: ["north.test", "south.test"],
  },
  approved: [PRIMARY, ALTERNATE],
  allowReducedReview: false,
  freshness,
  ...over,
});

const decide = (
  catalog: readonly CatalogEntry[],
  over: Partial<RolePolicy> = {},
  request: Partial<RouteRequest> = {},
): Decision =>
  decideRoute({ policy: policy(over), catalog, phase: "prepared", now: NOW, authors: [], ...request });

const brief = (decision: Decision): string =>
  decision.kind === "dispatch" || decision.kind === "confirm"
    ? `${decision.kind} ${decision.route.routeId}`
    : `${decision.kind} ${decision.reason}`;

function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}
function pick<T>(next: () => number, values: readonly [T, ...T[]]): T {
  return values[Math.floor(next() * values.length)] ?? values[0];
}
const shuffle = <T>(next: () => number, values: readonly T[]): T[] =>
  values
    .map((value) => ({ value, key: next() }))
    .sort((left, right) => left.key - right.key)
    .map(({ value }) => value);

describe("dispatch", () => {
  test("covers every phase, availability pair and pin setting", () => {
    let cases = 0;
    for (const phase of PHASES)
      for (const first of STATES)
        for (const second of STATES)
          for (const pinned of [false, true]) {
            const catalog = [
              service("primary", { availability: at(first) }),
              south({ availability: at(second) }),
            ];
            const actual = brief(decide(catalog, pinned ? { selection: PIN } : {}, { phase }));
            let expected: string;
            if (["completed", "failed", "stopped"].includes(phase)) expected = "blocked attempt_finished";
            else if (phase !== "prepared") expected = "blocked effect_may_have_started";
            else if (first === "ready") expected = "dispatch primary";
            else if (first === "unknown") expected = "blocked availability_unknown";
            else if (!pinned && second === "ready") expected = "dispatch alternate";
            else if (first === "cooling") expected = "wait cooling";
            else expected = pinned ? "blocked pinned_unavailable" : "blocked no_alternate";
            expect([phase, first, second, pinned, actual]).toEqual([phase, first, second, pinned, expected]);
            cases += 1;
          }
    expect(cases).toBe(PHASES.length * STATES.length ** 2 * 2);
  });

  test("ends a cooldown exactly when the service said it would", () => {
    const catalog = [service("primary", { availability: at("cooling", NOW + 50) })];
    const only = { approved: [PRIMARY] };
    expect(decide(catalog, only, { now: NOW + 49 })).toMatchObject({ kind: "wait", until: NOW + 50 });
    expect(brief(decide(catalog, only, { now: NOW + 50 }))).toBe("dispatch primary");
  });

  test("ignores expired or future availability", () => {
    const seen = (observedAt: number): CatalogEntry[] => [
      service("primary", { availability: { state: "down", observedAt } }), south(),
    ];
    expect(brief(decide(seen(NOW - 100)))).toBe("dispatch alternate");
    expect(brief(decide(seen(NOW - 101)))).toBe("blocked availability_unknown");
    expect(brief(decide(seen(NOW + 1)))).toBe("blocked availability_unknown");
  });

  test("allows an alternate after an outage outlives the primary evidence", () => {
    const evidence = { ...prove(service("primary")), observedAt: NOW - 5_000 };
    const down = service("primary", { evidence, availability: at("down") });
    expect(brief(decide([down, south()]))).toBe("dispatch alternate");
    expect(brief(decide([service("primary", { evidence }), south()]))).toBe("blocked evidence_stale");
  });

  test("never treats a missing primary as an outage", () => {
    expect(brief(decide([south()]))).toBe("blocked route_missing");
  });
});

describe("rights", () => {
  const FIELDS = [
    ["payer", "payer_mismatch"], ["permissionScope", "scope_mismatch"],
    ["retention", "retention_mismatch"], ["account", "account_mismatch"],
    ["destination", "destination_mismatch"],
  ] as const;

  test.each(FIELDS)("a changed %s stops primary and alternate routes", (field, reason) => {
    const changed = service("primary", { binding: { ...HOME, [field]: "changed" } });
    expect(brief(decide([changed, south()]))).toBe(`blocked ${reason}`);
    expect(brief(decide([changed, south()], { approved: [route(changed)] }))).toBe(`blocked ${reason}`);

    const other = south({ binding: { ...AWAY, [field]: "changed" } });
    const down = service("primary", { availability: at("down") });
    for (const approved of [[PRIMARY, ALTERNATE], [PRIMARY, route(other)]]) {
      const decision = decide([down, other], { approved });
      expect(brief(decision)).toBe("blocked no_alternate");
      expect(decision.audit.steps).toContainEqual({ routeId: "alternate", reason });
    }
  });

  test("allows unknown retention only on the approved primary", () => {
    const first = service("primary", { binding: { ...HOME, retention: null } });
    const second = south({ binding: { ...AWAY, retention: null } });
    const over = {
      approved: [route(first), route(second)],
      boundary: { ...policy().boundary, retention: null },
    };
    expect(brief(decide([first, second], over))).toBe("dispatch primary");
    const decision = decide([{ ...first, availability: at("down") }, second], over);
    expect(brief(decision)).toBe("blocked no_alternate");
    expect(decision.audit.steps).toContainEqual({ routeId: "alternate", reason: "retention_unknown" });
  });

  test("requires the role capability and every extra need", () => {
    expect(brief(decide([service("primary", { capabilities: ["review"] })]))).toBe("blocked capability_missing");
    expect(brief(decide([service("primary")], { needs: ["images"] }))).toBe("blocked capability_missing");
  });
});

describe("model and effort", () => {
  test("requires both parts of a pin", () => {
    const pin = (over: { model?: string; effort?: string }) =>
      brief(decide([service("primary")], { selection: { ...PIN, ...over } }));
    expect(pin({})).toBe("dispatch primary");
    expect(pin({ model: "" })).toBe("blocked model_missing");
    expect(pin({ effort: "" })).toBe("blocked effort_missing");
    expect(pin({ model: "pine-2" })).toBe("blocked identity_mismatch");
    expect(pin({ effort: "low" })).toBe("blocked effort_mismatch");
  });

  test("keeps client and service defaults apart", () => {
    const run = (from: "client_default" | "service_default", client: string | null, effort: string) =>
      brief(decide([service("primary")], {
        selection: { kind: "family", vendor: "north", family: "pine", effort: { from } },
        clientDefaultEffort: client,
        approved: [route(service("primary"), effort)],
      }));
    expect(run("client_default", "high", "high")).toBe("dispatch primary");
    expect(run("client_default", null, "low")).toBe("blocked effort_missing");
    expect(run("service_default", "high", "low")).toBe("dispatch primary");
    expect(run("service_default", "high", "high")).toBe("blocked effort_mismatch");
  });

  test("rejects an effort the service does not report", () => {
    const evidence = { ...prove(service("primary")), efforts: ["low"] };
    expect(brief(decide([service("primary", { evidence })]))).toBe("blocked effort_unsupported");
  });

  test("asks for approval of the newest verified version", () => {
    const next = service("next", { model: "pine-2", version: [1, 1] });
    expect(decide([service("primary"), next])).toMatchObject({
      kind: "confirm", reason: "newer_version", route: { routeId: "next", model: "pine-2", effort: "high" },
    });
    expect(decide([service("primary"), next], { approved: [] })).toMatchObject({
      kind: "confirm", reason: "approval_required", route: { routeId: "next" },
    });
    expect(brief(decide([service("primary"), next], { selection: PIN }))).toBe("dispatch primary");
    const weak = { ...next, evidence: { ...prove(next), efforts: ["low"] } };
    expect(brief(decide([service("primary"), weak]))).toBe("blocked effort_unsupported");
  });

  test("unusable evidence neither promotes a version nor permits dispatch", () => {
    const next = service("next", { model: "pine-2", version: [2] });
    const good = prove(next);
    const bad = [
      null, { ...good, model: "other" }, { ...good, account: "other" },
      { ...good, destination: "other" }, { ...good, observedAt: NOW + 1 },
      { ...good, observedAt: NOW - 1_001 },
    ];
    for (const evidence of bad) {
      const entry = { ...next, evidence };
      expect(brief(decide([service("primary"), entry]))).toBe("dispatch primary");
      expect(decide([entry], { approved: [route(next)] }).kind).toBe("blocked");
    }
  });

  test("refuses ambiguous versions and routes", () => {
    const twin = service("twin", { model: "pine-1b" });
    expect(brief(decide([service("primary"), twin]))).toBe("blocked version_ambiguous");
    expect(brief(decide([service("one"), service("two")], { approved: [] }))).toBe("blocked route_ambiguous");
  });

  test("reports what a harness served without inventing proof", () => {
    expect(judgeServed(PRIMARY, { kind: "reported", model: "pine-1" })).toBe("model_proven");
    expect(judgeServed(PRIMARY, { kind: "reported", model: "pine-0" })).toBe("served_model_mismatch");
    expect(judgeServed(PRIMARY, { kind: "unknown" })).toBe("route_unproven");
  });
});

test("an opaque harness runs only as explicitly unverified", () => {
  const selection = { kind: "harness", routeId: "harness", binding: HOME } as const;
  const decision = decide([opaque], { selection, approved: [] });
  expect(decision).toMatchObject({ kind: "unverified", reason: "opaque_harness", routeId: "harness" });
  expect(decision).not.toHaveProperty("route");
  expect(brief(decide([opaque], { approved: [{ ...PRIMARY, routeId: "harness" }] }))).toBe("blocked opaque_harness");
  expect(brief(decide([service("harness")], { selection }))).toBe("blocked identity_mismatch");
  expect(brief(decide([opaque], { selection }, { phase: "unknown" }))).toBe("blocked effect_may_have_started");
});

describe("catalog", () => {
  test("order and duplicates never change a result", () => {
    const catalog: CatalogEntry[] = [
      service("primary", { availability: at("down") }), south(), opaque,
      service("old", { model: "pine-0", version: [0, 9] }),
      service("clash"), service("clash", { fast: true }), service("broken", { version: [] }),
    ];
    const suggest = (entries: readonly CatalogEntry[]) =>
      suggestRoles({ catalog: entries, preferences: DEFAULT_PREFERENCES, freshness, now: NOW });
    const before = JSON.stringify(catalog);
    const decision = decide(catalog);
    const suggestions = suggest(catalog);
    expect(brief(decision)).toBe("dispatch alternate");
    expect(decision.audit.steps).toContainEqual({ routeId: "clash", reason: "conflicting_entry" });
    expect(decision.audit.steps).toContainEqual({ routeId: "broken", reason: "invalid_entry" });
    for (let seed = 1; seed <= 200; seed += 1) {
      const next = generator(seed);
      const copies = catalog
        .filter(() => next() < 0.5)
        .map((entry) => ({ ...entry, capabilities: shuffle(next, entry.capabilities) }));
      const mixed = shuffle(next, [...catalog, ...copies]);
      expect(decide(mixed)).toEqual(decision);
      expect(suggest(mixed)).toEqual(suggestions);
    }
    expect(JSON.stringify(catalog)).toBe(before);
  });

  test("a conflicting duplicate removes the approved route", () => {
    const clash = service("primary", { availability: at("down") });
    expect(brief(decide([service("primary"), clash, south()]))).toBe("blocked conflicting_entry");
  });

  test("bounds the catalog, approvals and audit", () => {
    const many = (count: number) =>
      Array.from({ length: count }, (_, index) => service(`bad-${index}`, { version: [] }));
    const full = decide([...many(LIMITS.catalogEntries - 1), service("primary")]);
    expect(brief(full)).toBe("dispatch primary");
    expect(full.audit.steps).toHaveLength(LIMITS.auditSteps);
    expect(full.audit.omitted).toBe(LIMITS.catalogEntries - 1 - LIMITS.auditSteps);
    expect(brief(decide(many(LIMITS.catalogEntries + 1)))).toBe("blocked catalog_too_large");
    const approved = Array.from({ length: LIMITS.approvedRoutes + 1 }, () => PRIMARY);
    expect(brief(decide([service("primary")], { approved }))).toBe("blocked invalid_policy");
  });
});

describe("roles and vendors", () => {
  test.each([0, 1, 2, 3, 4])("suggests honestly with %i vendors", (count) => {
    const catalog = ["north", "south", "east", "west"].slice(0, count).map((vendor, index) =>
      service(vendor, { vendor, family: `${vendor}-family`, model: `${vendor}-1`, fast: index === 0 }));
    const preferences = [{ role: "builder", families: ["north-family"], effort: "high" }] as const;
    const result = suggestRoles({ catalog, preferences, freshness, now: NOW });
    expect(result.map((item) => item.role)).toEqual([...ROLES]);
    const [coordinator, builder, , reviewer] = result;
    if (count === 0) {
      expect(result.every((item) => item.kind === "none")).toBe(true);
      return;
    }
    expect(coordinator).toMatchObject({ kind: "suggested", option: { vendor: "north", effort: null } });
    expect(builder).toMatchObject({ reason: "preferred_family", option: { vendor: "north", effort: "high" } });
    if (count === 1) expect(reviewer).toMatchObject({ kind: "suggested", option: { review: "reduced" } });
    else if (count === 2)
      expect(reviewer).toMatchObject({ kind: "suggested", option: { vendor: "south", review: "independent" } });
    else {
      if (reviewer?.kind !== "choose") throw new Error("expected a choice of reviewers");
      expect(reviewer.options).toHaveLength(count - 1);
      expect(reviewer.options.every((option) => option.review === "independent")).toBe(true);
    }
  });

  test("applies the default families without naming a version", () => {
    const familyFor = (role: string) =>
      DEFAULT_PREFERENCES.find((item) => item.role === role)?.families[0] ?? "missing";
    const catalog = [
      service("one", { family: familyFor("builder") }),
      south({ family: familyFor("interface") }),
    ];
    const result = suggestRoles({ catalog, preferences: DEFAULT_PREFERENCES, freshness, now: NOW });
    expect(result[1]).toMatchObject({ reason: "preferred_family", option: { routeId: "one" } });
    expect(result[2]).toMatchObject({ reason: "preferred_family", option: { routeId: "alternate" } });
    expect(result[3]).toMatchObject({ option: { routeId: "alternate", review: "independent" } });
  });

  test("one vendor can review only with explicit reduced review", () => {
    const run = (allowReducedReview: boolean, authors: readonly (string | null)[]) =>
      decide([service("primary")], { role: "reviewer", allowReducedReview }, { authors });
    expect(run(false, ["south"])).toMatchObject({ kind: "dispatch", review: "independent" });
    for (const authors of [["north"], ["south", "north"], [null], []]) {
      expect(brief(run(false, authors))).toBe("blocked review_not_independent");
      expect(run(true, authors)).toMatchObject({ kind: "dispatch", review: "reduced" });
    }
  });
});

test("random catalogs dispatch only proven, approved and permitted routes", () => {
  const witnesses = { primary: 0, alternate: 0, refused: 0 };
  for (let seed = 1; seed <= 5_000; seed += 1) {
    const next = generator(seed);
    const vary = (entry: ServiceEntry): ServiceEntry => {
      const good = prove(entry);
      const binding = next() < 0.15 ? { ...entry.binding, payer: "payer-b" } : entry.binding;
      const evidence = next() < 0.7 ? good : pick<ServiceEvidence | null>(next, [
        null, { ...good, model: "other" }, { ...good, observedAt: NOW - 2_000 }, { ...good, efforts: [] },
      ]);
      const availability = pick(next, [at("ready"), at("down"), at("cooling"), at("cooling", NOW), at("unknown")]);
      return { ...entry, binding, evidence, availability };
    };
    const catalog = [vary(service("primary")), vary(south())];
    const pinned = next() < 0.3;
    const phase = next() < 0.8 ? "prepared" : pick(next, PHASES);
    const decision = decide(catalog, pinned ? { selection: PIN } : {}, { phase });
    if (decision.kind !== "dispatch") {
      witnesses.refused += 1;
      continue;
    }
    const used = catalog.find((entry) => entry.id === decision.route.routeId);
    const usable = (entry: ServiceEntry | undefined) =>
      entry?.availability.state === "ready" ||
      (entry?.availability.state === "cooling" && entry.availability.until <= NOW);
    expect(phase).toBe("prepared");
    expect([PRIMARY, ALTERNATE]).toContainEqual(decision.route);
    expect(used?.binding).toEqual(decision.route.binding);
    expect(used?.evidence?.model).toBe(decision.route.model);
    expect(used?.evidence?.efforts).toContain("high");
    expect(used?.evidence?.observedAt).toBe(NOW);
    expect(usable(used)).toBe(true);
    if (decision.route.routeId === "primary") witnesses.primary += 1;
    else {
      witnesses.alternate += 1;
      expect(pinned).toBe(false);
      expect(usable(catalog[0])).toBe(false);
      expect(catalog[0]?.availability.state).not.toBe("unknown");
    }
  }
  expect(Math.min(...Object.values(witnesses))).toBeGreaterThan(50);
});
