/-!
# Formal Specification & Proofs for `smithersai/gui`

Machine-checked Lean 4 proofs (zero custom axioms, zero unproven obligations)
covering three critical state-machine and security invariants across the GUI
Swift, Web, and Zig core architecture:

1. **`LiveRunSessionRegistry` pin/unpin idempotence & lifecycle safety**
   (`LiveRunSessionRegistry.swift`):
   `pinRunTab` and `unpinRunTab` are idempotent, empty run IDs are ignored,
   `releaseIfUnpinned` NEVER tears down a pinned tab's live stream, unpinned
   tabs are torn down cleanly, and `resetForTests` wipes all sessions and pins.
2. **Pairing credential expiry, single-use redemption & per-user isolation**
   (`web/apps/sh/src/client/PairingCredential.ts`, attach pairing workflow):
   Expired pairing credentials (`now ≥ expiresAt`) are always rejected, redeemed
   credentials transition atomically to `used = true` so replay is impossible,
   and held credentials are strictly isolated by `userId` (never reused across
   account switches).
3. **Shape delta causal ordering & pessimistic write-echo convergence**
   (`Shared/Sources/SmithersStore/SmithersStore.swift`):
   Pessimistic writes with an expected `echoTable` complete ONLY once BOTH
   `writeAck` and the matching-table `shapeDelta` have arrived (commuting
   regardless of arrival order), mismatched table deltas never unblock a
   pending write, and the abstract shape log accepts strictly increasing
   sequence numbers from an empty log. The ordering proof concerns the
   model, with no assumed correspondence to Swift event delivery.
-/

namespace GuiFormal

-- ============================================================================
-- 1. LiveRunSessionRegistry (`LiveRunSessionRegistry.swift`)
-- ============================================================================

/-- Abstract state of `LiveRunSessionRegistry`: active session IDs and pinned run tab IDs. -/
structure RegistryState where
  sessions : List String
  pinned : List String
  deriving DecidableEq, Repr

def RegistryState.empty : RegistryState :=
  { sessions := [], pinned := [] }

def RegistryState.isPinned (r : RegistryState) (runId : String) : Bool :=
  r.pinned.contains runId

def RegistryState.hasSession (r : RegistryState) (runId : String) : Bool :=
  r.sessions.contains runId

/-- Insert `runId` into `pinned` if non-empty and absent (models `Set.insert` after `guard !runId.isEmpty`). -/
def RegistryState.pinRunTab (r : RegistryState) (runId : String) : RegistryState :=
  if runId == "" || r.pinned.contains runId then
    r
  else
    { r with pinned := runId :: r.pinned }

/-- Remove `runId` from `sessions` (models `teardownSession`). -/
def RegistryState.teardownSession (r : RegistryState) (runId : String) : RegistryState :=
  { r with sessions := r.sessions.filter (fun s => s != runId) }

/-- Unpin `runId` and tear down its session (models `unpinRunTab`). -/
def RegistryState.unpinRunTab (r : RegistryState) (runId : String) : RegistryState :=
  if runId == "" then
    r
  else
    { sessions := r.sessions.filter (fun s => s != runId)
    , pinned := r.pinned.filter (fun p => p != runId)
    }

/-- Tear down `runId`'s session ONLY when not pinned (models `releaseIfUnpinned`). -/
def RegistryState.releaseIfUnpinned (r : RegistryState) (runId : String) : RegistryState :=
  if r.isPinned runId then r else r.teardownSession runId

/-- Ensure a session exists for `runId` (models `session(for:smithers:)`). -/
def RegistryState.ensureSession (r : RegistryState) (runId : String) : RegistryState :=
  if r.sessions.contains runId then r else { r with sessions := runId :: r.sessions }

/-- Models `resetForTests()`. -/
def RegistryState.resetForTests (_r : RegistryState) : RegistryState :=
  RegistryState.empty

/-- Pinning a run tab twice is exact state idempotence: `pin(pin(r, id), id) = pin(r, id)`. -/
theorem pinRunTab_idempotent (r : RegistryState) (runId : String) :
    (r.pinRunTab runId).pinRunTab runId = r.pinRunTab runId := by
  unfold RegistryState.pinRunTab
  by_cases hEmpty : runId = ""
  · simp [hEmpty]
  · by_cases hMem : runId ∈ r.pinned
    · simp [hMem]
    · simp [hEmpty, hMem]

/-- Empty `runId` is never pinned by `pinRunTab`. -/
theorem pinRunTab_ignores_empty (r : RegistryState) :
    r.pinRunTab "" = r := by
  simp [RegistryState.pinRunTab]

/-- Pinning a non-empty `runId` makes `isPinned` true. -/
theorem pinRunTab_sets_pinned (r : RegistryState) (runId : String) (hNe : runId ≠ "") :
    (r.pinRunTab runId).isPinned runId = true := by
  unfold RegistryState.pinRunTab RegistryState.isPinned
  by_cases hMem : runId ∈ r.pinned <;> simp [hNe, hMem]

/-- Unpinning a run tab twice is exact state idempotence: `unpin(unpin(r, id), id) = unpin(r, id)`. -/
theorem unpinRunTab_idempotent (r : RegistryState) (runId : String) :
    (r.unpinRunTab runId).unpinRunTab runId = r.unpinRunTab runId := by
  unfold RegistryState.unpinRunTab
  by_cases hEmpty : runId = ""
  · simp [hEmpty]
  · simp only [beq_false_of_ne hEmpty, Bool.false_eq_true, ↓reduceIte,
      List.filter_filter, Bool.and_self]

/-- Unpinning a non-empty `runId` guarantees BOTH `isPinned = false` and `hasSession = false`. -/
theorem unpinRunTab_clears_pin_and_session (r : RegistryState) (runId : String)
    (hNe : runId ≠ "") :
    (r.unpinRunTab runId).isPinned runId = false ∧
    (r.unpinRunTab runId).hasSession runId = false := by
  unfold RegistryState.unpinRunTab RegistryState.isPinned RegistryState.hasSession
  simp [hNe]

/-- Unpinning a non-empty ID preserves every other session and pin in its original order. -/
theorem unpinRunTab_preserves_other_entries (r : RegistryState) (runId : String)
    (hNe : runId ≠ "") :
    (r.unpinRunTab runId).sessions = r.sessions.filter (fun s => s != runId) ∧
    (r.unpinRunTab runId).pinned = r.pinned.filter (fun p => p != runId) := by
  simp [RegistryState.unpinRunTab, hNe]

/-- Duplicate session and pin entries are all removed while unrelated sessions retain order. -/
theorem unpinRunTab_duplicate_removal_regression :
    (RegistryState.unpinRunTab
      { sessions := ["a", "b", "a", "c"], pinned := ["a", "a"] } "a") =
      { sessions := ["b", "c"], pinned := [] } := by
  decide

/-- Backgrounding a pinned tab (`releaseIfUnpinned`) NEVER tears down its active session. -/
theorem releaseIfUnpinned_preserves_pinned (r : RegistryState) (runId : String)
    (hPinned : r.isPinned runId = true) :
    r.releaseIfUnpinned runId = r := by
  simp [RegistryState.releaseIfUnpinned, hPinned]

/-- `releaseIfUnpinned` tears down the session whenever `runId` is not pinned. -/
theorem releaseIfUnpinned_tears_down_unpinned (r : RegistryState) (runId : String)
    (hUnpinned : r.isPinned runId = false) :
    (r.releaseIfUnpinned runId).hasSession runId = false := by
  unfold RegistryState.releaseIfUnpinned RegistryState.teardownSession RegistryState.hasSession
  simp [hUnpinned]

/-- `resetForTests` clears every session and every pinned tab. -/
theorem resetForTests_clears_all (r : RegistryState) (runId : String) :
    (r.resetForTests).hasSession runId = false ∧
    (r.resetForTests).isPinned runId = false := by
  simp [RegistryState.resetForTests, RegistryState.empty,
    RegistryState.hasSession, RegistryState.isPinned]

-- ============================================================================
-- 2. Pairing Credential Expiry, Single-Use & User Isolation
-- ============================================================================

/-- Pairing credential record with explicit expiration timestamp and single-use flag. -/
structure PairingToken where
  tokenId : String
  userId : String
  expiresAt : Nat
  used : Bool
  deriving DecidableEq, Repr

/-- Rejection reasons when redeeming a pairing credential. -/
inductive PairingError where
  | notFound
  | expired
  | alreadyUsed
  deriving DecidableEq, Repr

/-- Outcome of attempting to redeem a pairing credential at timestamp `now`. -/
inductive RedeemOutcome where
  | accepted (nextToken : PairingToken)
  | rejected (err : PairingError)
  deriving DecidableEq, Repr

/-- Atomic single-use + expiry check for a pairing credential. -/
def redeemToken (tok : PairingToken) (now : Nat) : RedeemOutcome :=
  if tok.used then
    .rejected .alreadyUsed
  else if now ≥ tok.expiresAt then
    .rejected .expired
  else
    .accepted { tok with used := true }

/-- An expired pairing credential (`now ≥ expiresAt`) is NEVER accepted. -/
theorem pairing_expired_rejected (tok : PairingToken) (now : Nat)
    (hUnused : tok.used = false) (hExp : now ≥ tok.expiresAt) :
    redeemToken tok now = .rejected .expired := by
  simp [redeemToken, hUnused, hExp]

/-- An already-used pairing credential is ALWAYS rejected with `.alreadyUsed` (zero replay). -/
theorem pairing_replay_rejected (tok : PairingToken) (now : Nat)
    (hUsed : tok.used = true) :
    redeemToken tok now = .rejected .alreadyUsed := by
  simp [redeemToken, hUsed]

/-- Atomic single-use soundness: if a first redemption succeeds producing `tok'`,
    any subsequent redemption of `tok'` at ANY timestamp `now2` MUST fail with `.alreadyUsed`. -/
theorem pairing_single_use_sound (tok tok' : PairingToken) (now1 now2 : Nat)
    (hOk : redeemToken tok now1 = .accepted tok') :
    redeemToken tok' now2 = .rejected .alreadyUsed := by
  unfold redeemToken at hOk
  split at hOk
  · cases hOk
  · split at hOk
    · cases hOk
    · cases hOk
      simp [redeemToken]

/-- Held pairing credential cache (`web/apps/sh/src/client/PairingCredential.ts`). -/
structure HeldCredential where
  userId : String
  tokenValue : String
  deriving DecidableEq, Repr

/-- Lookup reusable credential strictly scoped to `requestUserId`. -/
def lookupHeldCredential (held : Option HeldCredential) (requestUserId : String) :
    Option HeldCredential :=
  match held with
  | none => none
  | some h => if h.userId == requestUserId then some h else none

/-- Account-switch isolation: a credential held for `userA` is NEVER returned to `userB ≠ userA`. -/
theorem pairing_user_isolation (h : HeldCredential) (otherUser : String)
    (hDiff : h.userId ≠ otherUser) :
    lookupHeldCredential (some h) otherUser = none := by
  simp [lookupHeldCredential, hDiff]

-- ============================================================================
-- 3. Shape Delta Ordering & Pessimistic Write-Echo Synchronization
-- ============================================================================

/-- Pending pessimistic write waiting for both HTTP `writeAck` and matching `shapeDelta`
    (`Shared/Sources/SmithersStore/SmithersStore.swift:PendingEcho`). -/
structure PendingWrite where
  echoTable : Option String
  didAck : Bool
  ackOk : Bool
  didSeeShapeEcho : Bool
  resumed : Bool
  deriving DecidableEq, Repr

def PendingWrite.start (echoTable : Option String) : PendingWrite :=
  { echoTable := echoTable
  , didAck := false
  , ackOk := false
  , didSeeShapeEcho := false
  , resumed := false
  }

/-- Models `SmithersStore.completeWrite` when `writeAck` arrives. -/
def PendingWrite.onWriteAck (p : PendingWrite) (ok : Bool) : PendingWrite :=
  if p.resumed then p
  else
    let done := p.echoTable.isNone || !ok || p.didSeeShapeEcho
    { p with didAck := true, ackOk := ok, resumed := done }

/-- Models `SmithersStore.routeShapeDelta` when a shape delta for `shapeTable` arrives. -/
def PendingWrite.onShapeDelta (p : PendingWrite) (shapeTable : String) : PendingWrite :=
  if p.resumed then p
  else
    match p.echoTable with
    | none => p
    | some expected =>
        if expected == shapeTable then
          { p with didSeeShapeEcho := true, resumed := p.didAck }
        else
          p

/-- With an `echoTable = some t` and `ok = true`, receiving ONLY `writeAck` does NOT resume yet. -/
theorem pessimistic_write_ack_alone_does_not_resume (t : String) :
    ((PendingWrite.start (some t)).onWriteAck true).resumed = false := by
  simp [PendingWrite.start, PendingWrite.onWriteAck]

/-- With an `echoTable = some t`, receiving ONLY `shapeDelta` does NOT resume yet. -/
theorem pessimistic_write_delta_alone_does_not_resume (t : String) :
    ((PendingWrite.start (some t)).onShapeDelta t).resumed = false := by
  simp [PendingWrite.start, PendingWrite.onShapeDelta]

/-- A `shapeDelta` for a different table NEVER satisfies `didSeeShapeEcho` or resumes the write. -/
theorem mismatched_table_delta_ignored (p : PendingWrite) (expected other : String)
    (hTable : p.echoTable = some expected) (hNe : expected ≠ other) :
    p.onShapeDelta other = p := by
  unfold PendingWrite.onShapeDelta
  split
  · rfl
  · simp [hTable, hNe]

/-- Order-independent convergence: `writeAck` then `shapeDelta` AND `shapeDelta` then `writeAck`
    BOTH resolve the pessimistic write (`resumed = true`) on matching table `t`. -/
theorem pessimistic_write_commutes_to_resumed (t : String) :
    (((PendingWrite.start (some t)).onWriteAck true).onShapeDelta t).resumed = true ∧
    (((PendingWrite.start (some t)).onShapeDelta t).onWriteAck true).resumed = true := by
  simp [PendingWrite.start, PendingWrite.onWriteAck, PendingWrite.onShapeDelta]

/-- A failed HTTP write (`ok = false`) resumes immediately without blocking forever on a shape echo. -/
theorem failed_write_ack_resumes_immediately (t : String) :
    ((PendingWrite.start (some t)).onWriteAck false).resumed = true := by
  simp [PendingWrite.start, PendingWrite.onWriteAck]

/-- Ordered electric shape delta log enforcing strict causal sequence ordering. -/
structure ShapeDelta where
  seq : Nat
  table : String
  pk : String
  deriving DecidableEq, Repr

structure ShapeLog where
  lastSeq : Nat
  applied : List ShapeDelta
  deriving DecidableEq, Repr

def ShapeLog.empty : ShapeLog :=
  { lastSeq := 0, applied := [] }

/-- Apply `d` only if its sequence number is strictly greater than `log.lastSeq`. -/
def ShapeLog.applyDelta (log : ShapeLog) (d : ShapeDelta) : ShapeLog :=
  if d.seq > log.lastSeq then
    { lastSeq := d.seq, applied := log.applied ++ [d] }
  else
    log

def ShapeLog.applyMany (log : ShapeLog) (ds : List ShapeDelta) : ShapeLog :=
  ds.foldl ShapeLog.applyDelta log

/-- Upper bound on applied sequence numbers. This alone does not imply strict order. -/
def ShapeLog.Ordered (log : ShapeLog) : Prop :=
  ∀ d ∈ log.applied, d.seq ≤ log.lastSeq

/-- In addition to the upper bound, every earlier delta precedes every later one. -/
def ShapeLog.StrictlyOrdered (log : ShapeLog) : Prop :=
  log.Ordered ∧ log.applied.Pairwise (fun x y => x.seq < y.seq)

/-- Stale or duplicate deltas (`d.seq ≤ log.lastSeq`) are rejected without mutating the log. -/
theorem shapeLog_rejects_stale (log : ShapeLog) (d : ShapeDelta) (hStale : d.seq ≤ log.lastSeq) :
    log.applyDelta d = log := by
  have hNotGt : ¬ (d.seq > log.lastSeq) := by omega
  simp [ShapeLog.applyDelta, hNotGt]

/-- `lastSeq` is monotonically non-decreasing across every delta application. -/
theorem shapeLog_lastSeq_mono (log : ShapeLog) (d : ShapeDelta) :
    log.lastSeq ≤ (log.applyDelta d).lastSeq := by
  by_cases hGt : d.seq > log.lastSeq
  · simp [ShapeLog.applyDelta, hGt]
    omega
  · simp [ShapeLog.applyDelta, hGt]

/-- `ShapeLog.Ordered` is preserved by every single delta application. -/
theorem shapeLog_applyDelta_preserves_ordered (log : ShapeLog) (d : ShapeDelta)
    (hOrd : log.Ordered) :
    (log.applyDelta d).Ordered := by
  unfold ShapeLog.applyDelta
  split
  · rename_i hGt
    intro x hx
    dsimp only at hx ⊢
    rw [List.mem_append] at hx
    rcases hx with hOld | hNew
    · have hLe := hOrd x hOld
      omega
    · simp only [List.mem_singleton] at hNew
      subst hNew
      exact Nat.le_refl _
  · exact hOrd

/-- Across ANY arbitrary stream of deltas (including out-of-order / duplicate frames),
    `lastSeq` never decreases and every applied delta satisfies `d.seq ≤ lastSeq`. -/
theorem shapeLog_applyMany_invariants (log : ShapeLog) (ds : List ShapeDelta)
    (hOrd : log.Ordered) :
    (log.applyMany ds).Ordered ∧ log.lastSeq ≤ (log.applyMany ds).lastSeq := by
  induction ds generalizing log with
  | nil => exact ⟨hOrd, Nat.le_refl _⟩
  | cons d rest ih =>
      simp only [ShapeLog.applyMany, List.foldl_cons]
      have hOrd1 := shapeLog_applyDelta_preserves_ordered log d hOrd
      have hMono1 := shapeLog_lastSeq_mono log d
      obtain ⟨hOrdEnd, hMonoRest⟩ := ih (log.applyDelta d) hOrd1
      exact ⟨hOrdEnd, Nat.le_trans hMono1 hMonoRest⟩

/-- Appending a new maximum preserves all earlier comparisons. -/
theorem shapeLog_applyDelta_strict (log : ShapeLog) (d : ShapeDelta)
    (h : log.StrictlyOrdered) : (log.applyDelta d).StrictlyOrdered := by
  refine ⟨shapeLog_applyDelta_preserves_ordered log d h.1, ?_⟩
  unfold ShapeLog.applyDelta
  split
  · rename_i hGt
    apply List.pairwise_append.mpr
    refine ⟨h.2, by simp, ?_⟩
    intro x hx y hy
    obtain rfl := List.mem_singleton.mp hy
    exact Nat.lt_of_le_of_lt (h.1 x hx) hGt
  · exact h.2

/-- Arbitrary batches, including stale or repeated frames, preserve strict order. -/
theorem shapeLog_applyMany_strict (log : ShapeLog) (ds : List ShapeDelta)
    (h : log.StrictlyOrdered) : (log.applyMany ds).StrictlyOrdered := by
  induction ds generalizing log with
  | nil => exact h
  | cons d rest ih => exact ih _ (shapeLog_applyDelta_strict log d h)

/-- No ordering assumption is needed on the incoming trace. -/
theorem shapeLog_from_empty_strict (ds : List ShapeDelta) :
    (ShapeLog.empty.applyMany ds).StrictlyOrdered :=
  shapeLog_applyMany_strict _ ds (by simp [ShapeLog.StrictlyOrdered, ShapeLog.Ordered, ShapeLog.empty])

end GuiFormal
