/**
 * Provider routing policy for connections the user owns.
 *
 * Every export is a pure function over values the caller supplies. Nothing here reads a
 * clock, logs, stores, schedules or contacts a service. Smithers flow actions call it.
 *
 * Assumptions
 * 1. The deployment supplies one catalog snapshot per call. Identical duplicates collapse.
 *    Entries that share an id and disagree are all discarded.
 * 2. `vendor` names the maker of a model and `destination` names where the data goes.
 * 3. `evidence` holds what the service itself reported, including supported efforts.
 *    Deployment claims without agreeing evidence never support an exact route.
 * 4. A family means its newest verified version inside the role's boundary. If that version
 *    lacks the effort or a capability the decision blocks. It never picks an older version.
 * 5. A route can change only while an attempt is `prepared`. After a proven refusal the host
 *    prepares a new attempt with fresh availability and asks again.
 * 6. The boundary lists every account and destination the person confirmed. A list with one
 *    destination therefore forbids sending work to another vendor.
 * 7. A cooldown ends at the time the service gave. Other availability expires with age.
 * 8. The client default effort comes from this product's settings. The service default is what
 *    the provider reports. Neither one stands in for the other.
 */

export const LIMITS = {
  catalogEntries: 256,
  approvedRoutes: 8,
  listItems: 32,
  textLength: 256,
  versionParts: 4,
  auditSteps: 16,
} as const;

export const ROLES = ["coordinator", "builder", "interface", "reviewer"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_CAPABILITY: Readonly<Record<Role, string>> = {
  coordinator: "coordinate",
  builder: "edit",
  interface: "interface",
  reviewer: "review",
};

export const PHASES = [
  "prepared", "dispatching", "running", "sealing", "stopping",
  "completed", "failed", "stopped", "unknown",
] as const;
export type AttemptPhase = (typeof PHASES)[number];

export const REASON_TEXT = {
  approved_route: "The approved route is ready.",
  approved_alternate: "The first choice is unavailable, so the approved alternate will be used.",
  approval_required: "Approve this exact route before work starts.",
  newer_version: "A newer verified version exists and needs your approval.",
  opaque_harness: "This harness does not prove which model or effort it uses.",
  cooling: "The service asked for a pause. Work can resume when it ends.",
  invalid_policy: "The routing settings are incomplete or malformed.",
  invalid_entry: "A catalog entry is malformed.",
  conflicting_entry: "Catalog entries share one identity but disagree.",
  catalog_too_large: "The model catalog is larger than the supported limit.",
  effect_may_have_started: "Outside work may have started, so the route cannot change.",
  attempt_finished: "This attempt has already ended.",
  route_missing: "No matching route is in the catalog.",
  identity_mismatch: "The catalog no longer matches the requested model.",
  model_missing: "Choose an exact model.",
  effort_missing: "Choose an effort level.",
  effort_mismatch: "The approved effort differs from the requested effort.",
  effort_unsupported: "The service does not report support for this effort.",
  payer_mismatch: "The payer differs from the one you approved.",
  scope_mismatch: "The permission scope differs from the one you approved.",
  retention_mismatch: "Data retention differs from what you approved.",
  retention_unknown: "Data retention is unknown, so an alternate cannot be shown to match.",
  account_mismatch: "The account differs from the ones you approved.",
  destination_mismatch: "The data destination differs from the ones you confirmed.",
  capability_missing: "The route lacks a capability this role needs.",
  evidence_missing: "The service has not confirmed this model.",
  evidence_mismatch: "The service evidence contradicts this route.",
  evidence_stale: "The service evidence is too old.",
  version_ambiguous: "The newest version in this family is ambiguous.",
  route_ambiguous: "Several routes match. Choose one.",
  availability_unknown: "Current availability is unknown.",
  unavailable: "The service is down.",
  pinned_unavailable: "The pinned route is down and cannot be replaced.",
  no_alternate: "The first choice is down and no approved alternate qualifies.",
  review_not_independent: "This reviewer is not independent of the author.",
  preferred_family: "This matches the recommended family for the role.",
  only_choice: "This is the only verified choice for the role.",
  person_choice: "Several verified choices exist. Choose one.",
  no_verified_route: "No verified route can fill this role.",
  served_model_mismatch: "The service answered with a different model.",
  route_unproven: "The harness did not report which model answered.",
} as const;
export type ReasonCode = keyof typeof REASON_TEXT;

export interface Binding {
  readonly account: string;
  readonly payer: string;
  readonly permissionScope: string;
  /** Null means the provider does not document retention. */
  readonly retention: string | null;
  readonly destination: string;
}

export type Availability =
  | { readonly state: "ready" | "down" | "unknown"; readonly observedAt: number }
  | {
      readonly state: "cooling";
      readonly cause: "quota" | "overload";
      readonly until: number;
      readonly observedAt: number;
    };

export interface ServiceEvidence {
  readonly model: string;
  readonly account: string;
  readonly destination: string;
  readonly efforts: readonly string[];
  readonly defaultEffort: string | null;
  readonly observedAt: number;
}

interface EntryBase {
  readonly id: string;
  readonly capabilities: readonly string[];
  readonly binding: Binding;
  readonly availability: Availability;
}

export interface ServiceEntry extends EntryBase {
  readonly kind: "service";
  readonly vendor: string;
  readonly family: string;
  readonly model: string;
  readonly version: readonly number[];
  /** The deployment declares this route fast and inexpensive enough to coordinate. */
  readonly fast: boolean;
  readonly evidence: ServiceEvidence | null;
}

/** An external harness that cannot prove its model. It carries no model claim. */
export interface OpaqueEntry extends EntryBase {
  readonly kind: "opaque";
}

export type CatalogEntry = ServiceEntry | OpaqueEntry;

export interface ExactRoute {
  readonly routeId: string;
  readonly vendor: string;
  readonly family: string;
  readonly model: string;
  readonly effort: string;
  readonly binding: Binding;
}

export type EffortChoice =
  | { readonly from: "exact"; readonly effort: string }
  | { readonly from: "client_default" }
  | { readonly from: "service_default" };

export type ModelSelection =
  | {
      readonly kind: "family";
      readonly vendor: string;
      readonly family: string;
      readonly effort: EffortChoice;
    }
  | {
      readonly kind: "pin";
      readonly vendor: string;
      readonly model: string;
      readonly effort: string;
    };

export type Selection =
  | ModelSelection
  | { readonly kind: "harness"; readonly routeId: string; readonly binding: Binding };

export interface Boundary {
  readonly payer: string;
  readonly permissionScope: string;
  readonly retention: string | null;
  readonly accounts: readonly string[];
  readonly destinations: readonly string[];
}

export interface Freshness {
  readonly evidenceMaxAgeMs: number;
  readonly availabilityMaxAgeMs: number;
}

export interface RolePolicy {
  readonly role: Role;
  readonly selection: Selection;
  readonly clientDefaultEffort: string | null;
  /** Capabilities required in addition to the one implied by the role. */
  readonly needs: readonly string[];
  readonly boundary: Boundary;
  /** Routes a person approved. The first is primary and the rest are ordered alternates. */
  readonly approved: readonly ExactRoute[];
  readonly allowReducedReview: boolean;
  readonly freshness: Freshness;
}

export interface RouteRequest {
  readonly policy: RolePolicy;
  readonly catalog: readonly CatalogEntry[];
  readonly phase: AttemptPhase;
  readonly now: number;
  /** Vendors that wrote the work under review. Null marks an unproven author. */
  readonly authors: readonly (string | null)[];
}

export interface AuditStep {
  readonly routeId: string;
  readonly reason: ReasonCode;
}

export interface Audit {
  readonly role: Role;
  readonly phase: AttemptPhase;
  readonly at: number;
  readonly selection: Selection["kind"];
  readonly steps: readonly AuditStep[];
  readonly omitted: number;
}

export type ReviewStrength = "independent" | "reduced" | "not_applicable";

export type Decision =
  | {
      readonly kind: "dispatch";
      readonly route: ExactRoute;
      readonly review: ReviewStrength;
      readonly reason: "approved_route" | "approved_alternate";
      readonly audit: Audit;
    }
  | {
      readonly kind: "confirm";
      readonly route: ExactRoute;
      readonly review: ReviewStrength;
      readonly reason: "approval_required" | "newer_version";
      readonly audit: Audit;
    }
  | {
      readonly kind: "unverified";
      readonly routeId: string;
      readonly binding: Binding;
      readonly review: ReviewStrength;
      readonly reason: "opaque_harness";
      readonly audit: Audit;
    }
  | {
      readonly kind: "wait";
      readonly until: number;
      readonly reason: "cooling";
      readonly audit: Audit;
    }
  | { readonly kind: "blocked"; readonly reason: ReasonCode; readonly audit: Audit };

type Refusal = ReasonCode | null;

interface Catalog {
  readonly entries: ReadonlyMap<string, CatalogEntry>;
  readonly rejected: readonly AuditStep[];
}

const isText = (value: string): boolean =>
  value.length > 0 && value.length <= LIMITS.textLength && value.trim() === value && !/\p{Cc}/u.test(value);
const isCount = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;
const isList = (values: readonly string[]): boolean =>
  values.length <= LIMITS.listItems && values.every(isText);
const isRetention = (value: string | null): boolean => value === null || isText(value);
const isFreshness = (value: Freshness): boolean =>
  isCount(value.evidenceMaxAgeMs) && isCount(value.availabilityMaxAgeMs);

const auditStep = (routeId: string, reason: ReasonCode): AuditStep => ({
  routeId: routeId.slice(0, LIMITS.textLength),
  reason,
});

function isEntry(entry: CatalogEntry): boolean {
  const { binding, availability } = entry;
  const base =
    isText(entry.id) &&
    isList(entry.capabilities) &&
    [binding.account, binding.payer, binding.permissionScope, binding.destination].every(isText) &&
    isRetention(binding.retention) &&
    isCount(availability.observedAt) &&
    (availability.state !== "cooling" || isCount(availability.until));
  if (!base || entry.kind === "opaque") return base;
  const { evidence, version } = entry;
  return (
    [entry.vendor, entry.family, entry.model].every(isText) &&
    version.length > 0 &&
    version.length <= LIMITS.versionParts &&
    version.every(isCount) &&
    (evidence === null ||
      ([evidence.model, evidence.account, evidence.destination].every(isText) &&
        isList(evidence.efforts) &&
        (evidence.defaultEffort === null || evidence.efforts.includes(evidence.defaultEffort)) &&
        isCount(evidence.observedAt)))
  );
}

function isPolicy(policy: RolePolicy): boolean {
  const { boundary } = policy;
  return (
    policy.approved.length <= LIMITS.approvedRoutes &&
    isList(policy.needs) &&
    isList(boundary.accounts) &&
    isList(boundary.destinations) &&
    [boundary.payer, boundary.permissionScope].every(isText) &&
    isRetention(boundary.retention) &&
    isFreshness(policy.freshness)
  );
}

function fingerprint(entry: CatalogEntry): string {
  const asSet = (values: readonly string[]) => [...new Set(values)].sort();
  const { binding: b, availability: a } = entry;
  const shared = [
    entry.kind, entry.id, asSet(entry.capabilities),
    b.account, b.payer, b.permissionScope, b.retention, b.destination,
    a.state, a.observedAt, a.state === "cooling" ? [a.until, a.cause] : null,
  ];
  if (entry.kind === "opaque") return JSON.stringify(shared);
  const e = entry.evidence;
  return JSON.stringify([
    ...shared, entry.vendor, entry.family, entry.model, entry.version, entry.fast,
    e && [e.model, e.account, e.destination, asSet(e.efforts), e.defaultEffort, e.observedAt],
  ]);
}

/** Groups by id in sorted order so the result never depends on catalog order. */
function readCatalog(source: readonly CatalogEntry[]): Catalog {
  const groups = new Map<string, CatalogEntry[]>();
  for (const entry of source) groups.set(entry.id, [...(groups.get(entry.id) ?? []), entry]);
  const entries = new Map<string, CatalogEntry>();
  const rejected: AuditStep[] = [];
  for (const id of [...groups.keys()].sort()) {
    const group = groups.get(id) ?? [];
    const [first] = group;
    if (first === undefined) continue;
    if (!group.every(isEntry)) rejected.push(auditStep(id, "invalid_entry"));
    else if (new Set(group.map(fingerprint)).size > 1) rejected.push(auditStep(id, "conflicting_entry"));
    else entries.set(id, first);
  }
  return { entries, rejected };
}

function lookup(catalog: Catalog, id: string): CatalogEntry | ReasonCode {
  return (
    catalog.entries.get(id) ??
    catalog.rejected.find((step) => step.routeId === id)?.reason ??
    "route_missing"
  );
}

function checkBinding(current: Binding, approved: Binding, boundary: Boundary): Refusal {
  if (current.payer !== approved.payer || current.payer !== boundary.payer) return "payer_mismatch";
  if (
    current.permissionScope !== approved.permissionScope ||
    current.permissionScope !== boundary.permissionScope
  ) return "scope_mismatch";
  if (current.retention !== approved.retention || current.retention !== boundary.retention)
    return "retention_mismatch";
  if (current.account !== approved.account || !boundary.accounts.includes(current.account))
    return "account_mismatch";
  if (
    current.destination !== approved.destination ||
    !boundary.destinations.includes(current.destination)
  ) return "destination_mismatch";
  return null;
}

function checkCapabilities(entry: CatalogEntry, policy: RolePolicy): Refusal {
  const needs = [ROLE_CAPABILITY[policy.role], ...policy.needs];
  return needs.every((need) => entry.capabilities.includes(need)) ? null : "capability_missing";
}

function checkEvidence(entry: ServiceEntry, freshness: Freshness, now: number): Refusal {
  const { evidence, binding } = entry;
  if (evidence === null) return "evidence_missing";
  if (
    evidence.model !== entry.model ||
    evidence.account !== binding.account ||
    evidence.destination !== binding.destination ||
    evidence.observedAt > now
  ) return "evidence_mismatch";
  return now - evidence.observedAt > freshness.evidenceMaxAgeMs ? "evidence_stale" : null;
}

const checkEffort = (entry: ServiceEntry, effort: string): Refusal =>
  entry.evidence?.efforts.includes(effort) === true ? null : "effort_unsupported";

function currentState(entry: CatalogEntry, freshness: Freshness, now: number): Availability["state"] {
  const { availability } = entry;
  if (availability.observedAt > now) return "unknown";
  if (availability.state === "cooling") return availability.until > now ? "cooling" : "ready";
  const expired = now - availability.observedAt > freshness.availabilityMaxAgeMs;
  return expired ? "unknown" : availability.state;
}

export function reviewStrength(
  role: Role,
  vendor: string | null,
  authors: readonly (string | null)[],
): ReviewStrength {
  if (role !== "reviewer") return "not_applicable";
  const independent =
    vendor !== null &&
    authors.length > 0 &&
    authors.every((author) => author !== null && author !== vendor);
  return independent ? "independent" : "reduced";
}

function checkReview(vendor: string | null, { policy, authors }: RouteRequest): Refusal {
  const reduced = reviewStrength(policy.role, vendor, authors) === "reduced";
  return reduced && !policy.allowReducedReview ? "review_not_independent" : null;
}

function compareVersions(left: readonly number[], right: readonly number[]): number {
  for (let part = 0; part < LIMITS.versionParts; part += 1) {
    const difference = (left[part] ?? 0) - (right[part] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** Expects entries of one family. One model must own the top version, and only that version. */
function newestOf(entries: readonly ServiceEntry[]): readonly ServiceEntry[] | "version_ambiguous" {
  const top = entries.reduce<ServiceEntry | null>(
    (best, entry) =>
      best === null || compareVersions(entry.version, best.version) > 0 ? entry : best,
    null,
  );
  if (top === null) return [];
  const isTop = (entry: ServiceEntry) => compareVersions(entry.version, top.version) === 0;
  if (entries.some((entry) => (entry.model === top.model) !== isTop(entry))) return "version_ambiguous";
  return entries.filter(isTop);
}

const matches = (selection: ModelSelection, entry: ServiceEntry): boolean =>
  entry.vendor === selection.vendor &&
  (selection.kind === "pin" ? entry.model === selection.model : entry.family === selection.family);

function resolve(
  selection: ModelSelection,
  catalog: Catalog,
  { policy, now }: RouteRequest,
): readonly ServiceEntry[] | ReasonCode {
  const inside = [...catalog.entries.values()].filter(
    (entry): entry is ServiceEntry =>
      entry.kind === "service" &&
      matches(selection, entry) &&
      checkBinding(entry.binding, entry.binding, policy.boundary) === null,
  );
  if (inside.length === 0) return "route_missing";
  const verified = inside.filter((entry) => checkEvidence(entry, policy.freshness, now) === null);
  if (verified.length === 0) return "evidence_missing";
  return selection.kind === "pin" ? verified : newestOf(verified);
}

function wantedEffort(
  selection: ModelSelection,
  policy: RolePolicy,
  entry: ServiceEntry,
): string | null {
  const choice: EffortChoice =
    selection.kind === "pin" ? { from: "exact", effort: selection.effort } : selection.effort;
  let effort: string | null;
  if (choice.from === "exact") effort = choice.effort;
  else if (choice.from === "client_default") effort = policy.clientDefaultEffort;
  else effort = entry.evidence?.defaultEffort ?? null;
  return effort !== null && isText(effort) ? effort : null;
}

/** Confirms that an approval still describes the catalog entry it names. */
function approvedEntry(
  route: ExactRoute,
  catalog: Catalog,
  policy: RolePolicy,
): ServiceEntry | ReasonCode {
  const entry = lookup(catalog, route.routeId);
  if (typeof entry === "string") return entry;
  if (entry.kind === "opaque") return "opaque_harness";
  const same =
    entry.vendor === route.vendor && entry.family === route.family && entry.model === route.model;
  if (!same) return "identity_mismatch";
  return (
    checkBinding(entry.binding, route.binding, policy.boundary) ??
    checkCapabilities(entry, policy) ??
    entry
  );
}

function checkAlternate(route: ExactRoute, catalog: Catalog, request: RouteRequest): Refusal {
  const { policy, now } = request;
  if (policy.boundary.retention === null) return "retention_unknown";
  const entry = approvedEntry(route, catalog, policy);
  if (typeof entry === "string") return entry;
  const refusal =
    checkEvidence(entry, policy.freshness, now) ??
    checkEffort(entry, route.effort) ??
    checkReview(entry.vendor, request);
  if (refusal !== null) return refusal;
  const state = currentState(entry, policy.freshness, now);
  if (state === "ready") return null;
  if (state === "cooling") return "cooling";
  return state === "down" ? "unavailable" : "availability_unknown";
}

/** Decides whether one prepared attempt may start, and on which exact approved route. */
export function decideRoute(request: RouteRequest): Decision {
  const { policy, phase, now } = request;
  const { selection, freshness } = policy;
  const steps: AuditStep[] = [];
  let rejected: readonly AuditStep[] = [];

  const audit = (): Audit => {
    const all = [...steps, ...rejected];
    return {
      role: policy.role,
      phase,
      at: now,
      selection: selection.kind,
      steps: all.slice(0, LIMITS.auditSteps),
      omitted: Math.max(0, all.length - LIMITS.auditSteps),
    };
  };
  const blocked = (reason: ReasonCode): Decision => ({ kind: "blocked", reason, audit: audit() });
  const review = (vendor: string | null) => reviewStrength(policy.role, vendor, request.authors);
  const dispatch = (
    route: ExactRoute,
    reason: "approved_route" | "approved_alternate",
  ): Decision => ({ kind: "dispatch", route, review: review(route.vendor), reason, audit: audit() });

  if (phase === "completed" || phase === "failed" || phase === "stopped")
    return blocked("attempt_finished");
  if (phase !== "prepared") return blocked("effect_may_have_started");
  if (!isPolicy(policy) || !isCount(now) || request.authors.length > LIMITS.listItems)
    return blocked("invalid_policy");
  if (request.catalog.length > LIMITS.catalogEntries) return blocked("catalog_too_large");
  const catalog = readCatalog(request.catalog);
  rejected = catalog.rejected;

  if (selection.kind === "harness") {
    const entry = lookup(catalog, selection.routeId);
    if (typeof entry === "string") return blocked(entry);
    if (entry.kind !== "opaque") return blocked("identity_mismatch");
    const refusal =
      checkBinding(entry.binding, selection.binding, policy.boundary) ??
      checkCapabilities(entry, policy) ??
      checkReview(null, request);
    if (refusal !== null) return blocked(refusal);
    const state = currentState(entry, freshness, now);
    if (state === "cooling" && entry.availability.state === "cooling")
      return { kind: "wait", until: entry.availability.until, reason: "cooling", audit: audit() };
    if (state !== "ready") return blocked(state === "down" ? "unavailable" : "availability_unknown");
    return {
      kind: "unverified",
      routeId: entry.id,
      binding: entry.binding,
      review: review(null),
      reason: "opaque_harness",
      audit: audit(),
    };
  }

  const confirm = (
    found: readonly ServiceEntry[],
    reason: "approval_required" | "newer_version",
  ): Decision => {
    const [entry, ...others] = found;
    if (entry === undefined) return blocked("route_missing");
    if (others.length > 0) return blocked("route_ambiguous");
    const effort = wantedEffort(selection, policy, entry);
    if (effort === null) return blocked("effort_missing");
    const refusal =
      checkCapabilities(entry, policy) ??
      checkEffort(entry, effort) ??
      checkReview(entry.vendor, request);
    if (refusal !== null) return blocked(refusal);
    const { id: routeId, vendor, family, model, binding } = entry;
    const route: ExactRoute = { routeId, vendor, family, model, effort, binding };
    return { kind: "confirm", route, review: review(vendor), reason, audit: audit() };
  };

  if (selection.kind === "pin" && !isText(selection.model)) return blocked("model_missing");
  const [primary, ...alternates] = policy.approved;
  if (primary === undefined) {
    const found = resolve(selection, catalog, request);
    return typeof found === "string" ? blocked(found) : confirm(found, "approval_required");
  }

  const entry = approvedEntry(primary, catalog, policy);
  if (typeof entry === "string") return blocked(entry);
  if (!matches(selection, entry)) return blocked("identity_mismatch");
  if (selection.kind === "family") {
    const newest = resolve(selection, catalog, request);
    if (newest === "version_ambiguous") return blocked(newest);
    const top = typeof newest === "string" ? undefined : newest[0];
    if (typeof newest !== "string" && top && compareVersions(top.version, entry.version) > 0)
      return confirm(newest, "newer_version");
  }
  const effort = wantedEffort(selection, policy, entry);
  if (effort === null) return blocked("effort_missing");
  if (effort !== primary.effort) return blocked("effort_mismatch");

  // A long outage ages the evidence, so stale evidence may still lead to an alternate.
  const state = currentState(entry, freshness, now);
  const away = state === "down" || state === "cooling";
  const evidence = checkEvidence(entry, freshness, now);
  if (evidence !== null && !(away && evidence === "evidence_stale")) return blocked(evidence);
  const refusal = checkEffort(entry, effort) ?? checkReview(entry.vendor, request);
  if (refusal !== null) return blocked(refusal);
  if (state === "ready") return dispatch(primary, "approved_route");
  if (state === "unknown") return blocked("availability_unknown");

  steps.push(auditStep(primary.routeId, state === "cooling" ? "cooling" : "unavailable"));
  if (selection.kind === "family") {
    for (const alternate of alternates) {
      const reason = checkAlternate(alternate, catalog, request);
      if (reason === null) return dispatch(alternate, "approved_alternate");
      steps.push(auditStep(alternate.routeId, reason));
    }
  }
  if (state === "cooling" && entry.availability.state === "cooling")
    return { kind: "wait", until: entry.availability.until, reason: "cooling", audit: audit() };
  return blocked(selection.kind === "pin" ? "pinned_unavailable" : "no_alternate");
}

export interface Preference {
  readonly role: Role;
  /** Family names in the person's order. The first one present wins. */
  readonly families: readonly string[];
  readonly effort: string | null;
}

/** Starting recommendations. Families are names only, and versions come from the catalog. */
export const DEFAULT_PREFERENCES: readonly Preference[] = [
  { role: "coordinator", families: [], effort: null },
  { role: "builder", families: ["opus"], effort: null },
  { role: "interface", families: ["astra"], effort: null },
  { role: "reviewer", families: [], effort: null },
];

export interface RouteOption {
  readonly routeId: string;
  readonly vendor: string;
  readonly family: string;
  readonly model: string;
  readonly binding: Binding;
  /** The preferred effort when the service supports it. Null means the person must choose. */
  readonly effort: string | null;
  readonly serviceDefaultEffort: string | null;
  readonly availability: Availability["state"];
  readonly review: ReviewStrength;
}

export type Suggestion =
  | {
      readonly kind: "suggested";
      readonly role: Role;
      readonly option: RouteOption;
      readonly reason: "preferred_family" | "only_choice";
    }
  | {
      readonly kind: "choose";
      readonly role: Role;
      readonly options: readonly RouteOption[];
      readonly reason: "person_choice";
    }
  | { readonly kind: "none"; readonly role: Role; readonly reason: ReasonCode };

export interface SuggestionRequest {
  readonly catalog: readonly CatalogEntry[];
  readonly preferences: readonly Preference[];
  readonly freshness: Freshness;
  readonly now: number;
}

/**
 * Proposes one route per role for a person to approve. A suggestion is never permission to
 * dispatch. Equal candidates are returned as a choice and are not ranked.
 */
export function suggestRoles(request: SuggestionRequest): readonly Suggestion[] {
  const { freshness, now, preferences } = request;
  const nothing = (reason: ReasonCode) =>
    ROLES.map((role): Suggestion => ({ kind: "none", role, reason }));
  if (!isCount(now) || !isFreshness(freshness)) return nothing("invalid_policy");
  if (request.catalog.length > LIMITS.catalogEntries) return nothing("catalog_too_large");

  const families = new Map<string, ServiceEntry[]>();
  for (const entry of readCatalog(request.catalog).entries.values()) {
    if (entry.kind !== "service" || checkEvidence(entry, freshness, now) !== null) continue;
    const key = JSON.stringify([entry.vendor, entry.family]);
    families.set(key, [...(families.get(key) ?? []), entry]);
  }
  const current: ServiceEntry[] = [];
  for (const entries of families.values()) {
    const newest = newestOf(entries);
    if (newest !== "version_ambiguous") current.push(...newest);
  }

  const suggest = (role: Role, builder: string | null): Suggestion => {
    const capable = current.filter((entry) => entry.capabilities.includes(ROLE_CAPABILITY[role]));
    const suited = capable.filter(
      (entry) =>
        (role !== "coordinator" || entry.fast) && (role !== "reviewer" || entry.vendor !== builder),
    );
    const pool = suited.length > 0 ? suited : capable;
    const preference = preferences.find((candidate) => candidate.role === role);
    const family = preference?.families.find((name) => pool.some((entry) => entry.family === name));
    const wanted = preference?.effort ?? null;
    const options = pool
      .filter((entry) => family === undefined || entry.family === family)
      .map((entry): RouteOption => ({
        routeId: entry.id,
        vendor: entry.vendor,
        family: entry.family,
        model: entry.model,
        binding: entry.binding,
        effort: wanted !== null && checkEffort(entry, wanted) === null ? wanted : null,
        serviceDefaultEffort: entry.evidence?.defaultEffort ?? null,
        availability: currentState(entry, freshness, now),
        review: reviewStrength(role, entry.vendor, [builder]),
      }));
    const [option, ...others] = options;
    if (option === undefined) return { kind: "none", role, reason: "no_verified_route" };
    if (others.length > 0) return { kind: "choose", role, options, reason: "person_choice" };
    const reason = family === undefined ? "only_choice" : "preferred_family";
    return { kind: "suggested", role, option, reason };
  };

  const builder = suggest("builder", null);
  const vendor = builder.kind === "suggested" ? builder.option.vendor : null;
  return ROLES.map((role) => (role === "builder" ? builder : suggest(role, vendor)));
}

export type Served =
  | { readonly kind: "reported"; readonly model: string }
  | { readonly kind: "unknown" };

/** Judges the model a harness reported after dispatch. It says nothing about effort. */
export function judgeServed(
  route: ExactRoute,
  served: Served,
): "model_proven" | "served_model_mismatch" | "route_unproven" {
  if (served.kind === "unknown") return "route_unproven";
  return served.model === route.model ? "model_proven" : "served_model_mismatch";
}
