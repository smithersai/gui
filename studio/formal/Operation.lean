/-
A model of one host operation from the moment `prepare` has recorded it.

`act` follows `host/src/operations.ts` branch by branch. The theorems cover every finite sequence of
calls, including refused calls, forged claims, lost answers and rolled back transactions. The last
section prints bounded traces that `check-operation.ts` replays against the production class.

Owners, references, receipts and evidence are natural numbers here because the ledger only ever
compares them for equality.
-/

namespace Operation

/-! ## Model -/

inductive Phase where
  | prepared | dispatching | unknown | succeeded | failed | absent
  deriving DecidableEq

/-- Production marks these rows with `settled_at`. -/
def Phase.terminal : Phase → Bool
  | .succeeded | .failed | .absent => true
  | .prepared | .dispatching | .unknown => false

structure Row where
  phase : Phase
  owner : Option Nat
  fence : Nat
  providerRef : Option Nat
  receipt : Option Nat
  evidence : Option Nat
  delivered : Bool
  deriving DecidableEq

structure Claim where
  owner : Nat
  fence : Nat

/-- What a reconciliation can conclude. -/
inductive Verdict where
  | succeeded (receipt : Nat)
  | failed (receipt : Nat)
  | absent

def Verdict.phase : Verdict → Phase
  | .succeeded _ => .succeeded
  | .failed _ => .failed
  | .absent => .absent

def Verdict.receipt : Verdict → Option Nat
  | .succeeded receipt => some receipt
  | .failed receipt => some receipt
  | .absent => none

/-- Every call that can reach the row. Claims are arbitrary, so forged and stale ones are included. -/
inductive Call where
  | prepareAgain (sameId : Bool)
  | admitAs (inScope : Bool) (owner : Nat)
  | accept (claim : Claim) (ref : Nat)
  | settle (claim : Claim) (ok : Bool) (receipt : Nat)
  | recover (owner : Nat)
  | reconcile (claim : Claim) (verdict : Verdict) (evidence : Nat)
  | deliver

/-- The claim that a call relies on, if it needs one. -/
def Call.claim : Call → Option Claim
  | .accept claim _ => some claim
  | .settle claim _ _ => some claim
  | .reconcile claim _ _ => some claim
  | _ => none

inductive Refusal where
  | scopeConflict | staleOwner | wrongClaim | referenceConflict
  | settlementConflict | notAdmitted | notSettled

inductive Reply where
  | repeated
  | equivalent
  | granted (claim : Claim)
  | claimed (claim : Claim)
  | settled
  | unknown
  | recorded
  | refused (why : Refusal)

def Reply.grantCount : Reply → Nat
  | .granted _ => 1
  | _ => 0

def Row.HeldBy (r : Row) (c : Claim) : Prop :=
  r.owner = some c.owner ∧ r.fence = c.fence

instance (r : Row) (c : Claim) : Decidable (r.HeldBy c) :=
  inferInstanceAs (Decidable (r.owner = some c.owner ∧ r.fence = c.fence))

/-- The shared ending of `settle` and `reconcile`. -/
def finish (r : Row) (c : Claim) (source target : Phase) (receipt evidence : Option Nat) :
    Row × Reply :=
  if r.HeldBy c then
    if r.phase.terminal then
      if r.phase = target ∧ r.receipt = receipt ∧ r.evidence = evidence then (r, .recorded)
      else (r, .refused .settlementConflict)
    else if r.phase = source then
      ({ r with phase := target, receipt := receipt, evidence := evidence }, .recorded)
    else (r, .refused .wrongClaim)
  else (r, .refused .staleOwner)

/-- One atomic call. The pair holds the stored row and the reply. -/
def act (r : Row) : Call → Row × Reply
  | .prepareAgain sameId => (r, if sameId then .repeated else .equivalent)
  | .admitAs inScope owner =>
    if inScope = false then (r, .refused .scopeConflict)
    else if r.phase.terminal then (r, .settled)
    else if r.phase = .prepared then
      ({ r with phase := .dispatching, owner := some owner, fence := 1 }, .granted ⟨owner, 1⟩)
    else (r, .unknown)
  | .accept claim ref =>
    if r.HeldBy claim then
      if r.providerRef = some ref then (r, .recorded)
      else if r.providerRef.isSome then (r, .refused .referenceConflict)
      else if r.phase.terminal then (r, .refused .settlementConflict)
      else ({ r with providerRef := some ref }, .recorded)
    else (r, .refused .staleOwner)
  | .settle claim ok receipt =>
    finish r claim .dispatching (if ok then .succeeded else .failed) (some receipt) none
  | .recover owner =>
    if r.phase.terminal then (r, .settled)
    else if r.phase = .prepared then (r, .refused .notAdmitted)
    else
      ({ r with phase := .unknown, owner := some owner, fence := r.fence + 1 },
        .claimed ⟨owner, r.fence + 1⟩)
  | .reconcile claim verdict evidence =>
    finish r claim .unknown verdict.phase verdict.receipt (some evidence)
  | .deliver =>
    if r.phase.terminal then ({ r with delivered := true }, .recorded)
    else (r, .refused .notSettled)

/-- What became of a call. A lost answer committed first. A rollback left nothing behind. -/
inductive Fate where
  | returned | lost | rolledBack
  deriving DecidableEq

structure Event where
  call : Call
  fate : Fate

/-- The row together with the number of grants that ever committed. Production has no such count. -/
structure World where
  row : Row
  grants : Nat
  deriving DecidableEq

def start : World :=
  { row :=
      { phase := .prepared, owner := none, fence := 0, providerRef := none, receipt := none,
        evidence := none, delivered := false }
    grants := 0 }

def step (w : World) (e : Event) : World :=
  if e.fate = .rolledBack then w
  else
    { row := (act w.row e.call).1
      grants := w.grants + (act w.row e.call).2.grantCount }

/-- What the caller hears. -/
def answer (w : World) (e : Event) : Option Reply :=
  if e.fate = .returned then some (act w.row e.call).2 else none

def run (w : World) : List Event → World
  | [] => w
  | e :: es => run (step w e) es

/-! ## Every call makes one of six moves -/

inductive Move (r : Row) : Row × Reply → Prop where
  | stay (reply : Reply) (quiet : reply.grantCount = 0) : Move r (r, reply)
  | grant (owner : Nat) (unsent : r.phase = .prepared) :
      Move r ({ r with phase := .dispatching, owner := some owner, fence := 1 },
        .granted ⟨owner, 1⟩)
  | reference (ref : Nat) (live : r.phase.terminal = false) :
      Move r ({ r with providerRef := some ref }, .recorded)
  | takeOver (owner : Nat) (live : r.phase.terminal = false) (sent : r.phase ≠ .prepared) :
      Move r ({ r with phase := .unknown, owner := some owner, fence := r.fence + 1 },
        .claimed ⟨owner, r.fence + 1⟩)
  | close (claim : Claim) (phase : Phase) (receipt evidence : Option Nat)
      (held : r.HeldBy claim) (live : r.phase.terminal = false) (sent : r.phase ≠ .prepared)
      (closed : phase.terminal = true) :
      Move r ({ r with phase := phase, receipt := receipt, evidence := evidence }, .recorded)
  | deliver (closed : r.phase.terminal = true) :
      Move r ({ r with delivered := true }, .recorded)

theorem finish_moves (r : Row) (c : Claim) (source target : Phase) (receipt evidence : Option Nat)
    (live : source.terminal = false) (sent : source ≠ .prepared)
    (closed : target.terminal = true) :
    Move r (finish r c source target receipt evidence) := by
  unfold finish
  split
  · rename_i held
    split
    · split <;> exact .stay _ rfl
    · split
      · rename_i same
        exact .close c target receipt evidence held (by rw [same]; exact live)
          (by rw [same]; exact sent) closed
      · exact .stay _ rfl
  · exact .stay _ rfl

theorem act_moves (r : Row) (call : Call) : Move r (act r call) := by
  cases call with
  | prepareAgain _ =>
    simp only [act]
    split <;> exact .stay _ rfl
  | admitAs _ owner =>
    simp only [act]
    split
    · exact .stay _ rfl
    · split
      · exact .stay _ rfl
      · split
        · rename_i unsent
          exact .grant owner unsent
        · exact .stay _ rfl
  | accept _ ref =>
    simp only [act]
    split
    · split
      · exact .stay _ rfl
      · split
        · exact .stay _ rfl
        · split
          · exact .stay _ rfl
          · rename_i live
            exact .reference ref (by simpa using live)
    · exact .stay _ rfl
  | settle claim ok _ =>
    simp only [act]
    exact finish_moves r claim .dispatching _ _ _ rfl (by decide) (by cases ok <;> rfl)
  | recover owner =>
    simp only [act]
    split
    · exact .stay _ rfl
    · split
      · exact .stay _ rfl
      · rename_i live sent
        exact .takeOver owner (by simpa using live) sent
  | reconcile claim verdict _ =>
    simp only [act]
    exact finish_moves r claim .unknown _ _ _ rfl (by decide) (by cases verdict <;> rfl)
  | deliver =>
    simp only [act]
    split
    · rename_i closed
      exact .deliver closed
    · exact .stay _ rfl

/-! ## The invariant -/

structure Sound (w : World) : Prop where
  fresh : w.row.phase = .prepared → w.row.fence = 0 ∧ w.grants = 0
  once : w.row.phase ≠ .prepared → 0 < w.row.fence ∧ w.grants = 1
  handed : w.row.delivered = true → w.row.phase.terminal = true

theorem start_sound : Sound start := by
  constructor <;> simp [start]

theorem Move.sound {w : World} {out : Row × Reply} (m : Move w.row out) (h : Sound w) :
    Sound ⟨out.1, w.grants + out.2.grantCount⟩ := by
  obtain ⟨fresh, once, handed⟩ := h
  cases m with
  | stay reply quiet =>
    exact ⟨by simpa [quiet] using fresh, by simpa [quiet] using once, handed⟩
  | grant owner unsent =>
    have zero := (fresh unsent).2
    refine ⟨by simp, by simp [Reply.grantCount, zero], fun delivered => ?_⟩
    have settled := handed delivered
    simp [unsent, Phase.terminal] at settled
  | reference ref live =>
    exact ⟨by simpa [Reply.grantCount] using fresh, by simpa [Reply.grantCount] using once, handed⟩
  | takeOver owner live sent =>
    refine ⟨by simp, fun _ => ⟨Nat.succ_pos _, by simpa [Reply.grantCount] using (once sent).2⟩,
      fun delivered => ?_⟩
    have settled := handed delivered
    simp [live] at settled
  | close _ phase _ _ _ _ sent closed =>
    refine ⟨fun reset => ?_, fun _ => by simpa [Reply.grantCount] using once sent,
      fun _ => closed⟩
    have reset : phase = .prepared := reset
    simp [reset, Phase.terminal] at closed
  | deliver closed =>
    exact ⟨by simpa [Reply.grantCount] using fresh, by simpa [Reply.grantCount] using once,
      fun _ => closed⟩

theorem step_sound {w : World} (e : Event) (h : Sound w) : Sound (step w e) := by
  unfold step
  split
  · exact h
  · exact (act_moves w.row e.call).sound h

theorem run_sound (es : List Event) {w : World} (h : Sound w) : Sound (run w es) := by
  induction es generalizing w with
  | nil => exact h
  | cons e es ih =>
    simp only [run]
    exact ih (step_sound e h)

/-! ## Safety for every history -/

/-- No sequence of accepted, refused, lost or rolled back calls commits a second grant. -/
theorem grant_once (es : List Event) : (run start es).grants ≤ 1 := by
  have h := run_sound es start_sound
  by_cases p : (run start es).row.phase = .prepared
  · have := (h.fresh p).2
    omega
  · have := (h.once p).2
    omega

/-- A result is never marked as delivered before it exists. -/
theorem delivery_follows_settlement (es : List Event) :
    (run start es).row.delivered = true → (run start es).row.phase.terminal = true :=
  (run_sound es start_sound).handed

/-- A claim that the row does not hold changes nothing, whatever it tries to record. -/
theorem stale_refused {r : Row} {c : Claim} {call : Call} (uses : call.claim = some c)
    (stale : ¬ r.HeldBy c) : act r call = (r, .refused .staleOwner) := by
  cases call <;> simp [Call.claim] at uses <;> subst uses <;> simp [act, finish, stale]

theorem Move.fence_le {w : World} {out : Row × Reply} (m : Move w.row out) (h : Sound w) :
    w.row.fence ≤ out.1.fence := by
  cases m with
  | grant _ unsent => exact Nat.le_trans (Nat.le_of_eq (h.fresh unsent).1) (Nat.zero_le _)
  | takeOver => exact Nat.le_add_right _ 1
  | _ => exact Nat.le_refl _

theorem step_fence_le {w : World} (e : Event) (h : Sound w) :
    w.row.fence ≤ (step w e).row.fence := by
  unfold step
  split
  · exact Nat.le_refl _
  · exact (act_moves w.row e.call).fence_le h

theorem run_fence_le (es : List Event) {w : World} (h : Sound w) :
    w.row.fence ≤ (run w es).row.fence := by
  induction es generalizing w with
  | nil => exact Nat.le_refl _
  | cons e es ih =>
    simp only [run]
    exact Nat.le_trans (step_fence_le e h) (ih (step_sound e h))

theorem overtaken {w : World} (h : Sound w) {c : Claim} (older : c.fence < w.row.fence)
    (es : List Event) : ¬ (run w es).row.HeldBy c := by
  intro held
  obtain ⟨_, same⟩ := held
  have grown := run_fence_le es h
  omega

/--
Once a recovery commits, every claim issued before it is refused after any later history. The later
history may hold any number of further recoveries, and the recovery's own answer may be lost.
-/
theorem fenced_forever {w : World} (h : Sound w) {c : Claim} (issued : c.fence ≤ w.row.fence)
    (live : w.row.phase.terminal = false) (sent : w.row.phase ≠ .prepared)
    {owner : Nat} {fate : Fate} (committed : fate ≠ .rolledBack)
    (es : List Event) {call : Call} (uses : call.claim = some c) :
    act (run (step w ⟨.recover owner, fate⟩) es).row call =
      ((run (step w ⟨.recover owner, fate⟩) es).row, .refused .staleOwner) := by
  have raised : (step w ⟨.recover owner, fate⟩).row.fence = w.row.fence + 1 := by
    simp [step, act, committed, live, sent]
  exact stale_refused uses (overtaken (step_sound ⟨.recover owner, fate⟩ h) (by omega) es)

/-- The outcome, its receipt and its evidence. Together they identify a settlement. -/
def Row.settlement (r : Row) : Phase × Option Nat × Option Nat :=
  (r.phase, r.receipt, r.evidence)

theorem Row.phase_of_settlement {a b : Row} (same : a.settlement = b.settlement) :
    a.phase = b.phase := by
  simp only [Row.settlement, Prod.mk.injEq] at same
  exact same.1

theorem Move.settled_stays {r : Row} {out : Row × Reply} (m : Move r out)
    (closed : r.phase.terminal = true) :
    out.1.settlement = r.settlement ∧ (r.delivered = true → out.1.delivered = true) := by
  cases m with
  | stay => exact ⟨rfl, id⟩
  | deliver => exact ⟨rfl, fun _ => rfl⟩
  | grant _ unsent => simp [unsent, Phase.terminal] at closed
  | reference _ live => simp [live] at closed
  | takeOver _ live => simp [live] at closed
  | close _ _ _ _ _ live => simp [live] at closed

theorem step_keeps_settlement {w : World} (e : Event) (closed : w.row.phase.terminal = true) :
    (step w e).row.settlement = w.row.settlement ∧
      (w.row.delivered = true → (step w e).row.delivered = true) := by
  unfold step
  split
  · exact ⟨rfl, id⟩
  · exact (act_moves w.row e.call).settled_stays closed

/-- A terminal outcome keeps its identity through every later history, and so does its delivery. -/
theorem settlement_final (es : List Event) {w : World} (closed : w.row.phase.terminal = true) :
    (run w es).row.settlement = w.row.settlement ∧
      (w.row.delivered = true → (run w es).row.delivered = true) := by
  induction es generalizing w with
  | nil => exact ⟨rfl, id⟩
  | cons e es ih =>
    have now := step_keeps_settlement e closed
    have still : (step w e).row.phase.terminal = true := by
      rw [Row.phase_of_settlement now.1]
      exact closed
    have later := ih still
    simp only [run]
    exact ⟨later.1.trans now.1, fun delivered => later.2 (now.2 delivered)⟩

/-- An unknown outcome ends only when the current holder reconciles it and cites evidence. -/
theorem unknown_needs_evidence {r : Row} {call : Call} (before : r.phase = .unknown)
    (after : (act r call).1.phase ≠ .unknown) :
    ∃ claim verdict evidence, call = .reconcile claim verdict evidence ∧ r.HeldBy claim := by
  cases call with
  | reconcile claim verdict evidence =>
    refine ⟨claim, verdict, evidence, rfl, Decidable.byContradiction fun stale => after ?_⟩
    simp [act, finish, stale, before]
  | _ =>
    refine absurd ?_ after
    clear after
    simp only [act, finish]
    repeat' split
    all_goals simp_all [Phase.terminal]

/--
A caller that hears nothing cannot tell a commit from a rollback, although one of them granted the
dispatch. This is why a missing answer must lead to recovery and never to a second attempt.
-/
theorem silence_is_ambiguous :
    (∀ (w : World) (call : Call), answer w ⟨call, .lost⟩ = answer w ⟨call, .rolledBack⟩) ∧
    (step start ⟨.admitAs true 1, .lost⟩).grants = 1 ∧
    (step start ⟨.admitAs true 1, .rolledBack⟩).grants = 0 := by
  refine ⟨?_, by decide, by decide⟩
  intros
  simp [answer]

/-! ## Witnesses that the interesting histories exist -/

def progress : List Event := [
  ⟨.admitAs true 1, .returned⟩,
  ⟨.accept ⟨1, 1⟩ 1, .returned⟩,
  ⟨.settle ⟨1, 1⟩ true 1, .returned⟩,
  ⟨.deliver, .returned⟩,
  ⟨.deliver, .returned⟩]

/-- The grant commits and its answer vanishes. A second host recovers and the first returns late. -/
def lostAcknowledgement : List Event := [
  ⟨.admitAs true 1, .lost⟩,
  ⟨.prepareAgain false, .returned⟩,
  ⟨.admitAs true 2, .returned⟩,
  ⟨.recover 2, .returned⟩,
  ⟨.settle ⟨1, 1⟩ true 1, .returned⟩,
  ⟨.reconcile ⟨2, 2⟩ (.succeeded 1) 1, .returned⟩,
  ⟨.deliver, .returned⟩]

/-- One owner recovers twice, so its own first recovery is stale as well. -/
def repeatedRecovery : List Event := [
  ⟨.admitAs true 1, .returned⟩,
  ⟨.accept ⟨1, 1⟩ 1, .lost⟩,
  ⟨.recover 2, .lost⟩,
  ⟨.recover 2, .returned⟩,
  ⟨.reconcile ⟨2, 2⟩ (.succeeded 1) 1, .returned⟩,
  ⟨.settle ⟨2, 3⟩ true 1, .returned⟩,
  ⟨.reconcile ⟨2, 3⟩ .absent 1, .lost⟩,
  ⟨.reconcile ⟨2, 3⟩ .absent 1, .returned⟩,
  ⟨.reconcile ⟨2, 3⟩ .absent 2, .returned⟩,
  ⟨.admitAs true 1, .returned⟩]

/-- A grant that rolled back never happened, so the next owner may still receive the only one. -/
def rolledBackGrant : List Event := [
  ⟨.admitAs true 1, .rolledBack⟩,
  ⟨.admitAs true 2, .returned⟩,
  ⟨.settle ⟨2, 1⟩ false 1, .rolledBack⟩,
  ⟨.settle ⟨2, 1⟩ false 1, .returned⟩]

theorem progress_witness :
    (run start progress).row.settlement = (Phase.succeeded, some 1, none) ∧
    (run start progress).row.delivered = true ∧
    (run start progress).grants = 1 := by
  decide +kernel

theorem lost_acknowledgement_witness :
    (run start lostAcknowledgement).row.settlement = (Phase.succeeded, some 1, some 1) ∧
    (run start lostAcknowledgement).row.delivered = true ∧
    (run start lostAcknowledgement).grants = 1 := by
  decide +kernel

theorem repeated_recovery_witness :
    (run start repeatedRecovery).row.settlement = (Phase.absent, none, some 1) ∧
    (run start repeatedRecovery).row.fence = 3 ∧
    (run start repeatedRecovery).grants = 1 := by
  decide +kernel

/-! ## Oracle -/

def quote (text : String) : String := "\"" ++ text ++ "\""

def array (items : List String) : String := "[" ++ String.intercalate "," items ++ "]"

def named (kind : String) (n : Nat) : String := quote (kind ++ "-" ++ toString n)

def optional (kind : String) : Option Nat → String
  | some n => named kind n
  | none => "null"

def Phase.text : Phase → String
  | .prepared => "prepared"
  | .dispatching => "dispatching"
  | .unknown => "unknown"
  | .succeeded => "succeeded"
  | .failed => "failed"
  | .absent => "absent"

def Refusal.text : Refusal → String
  | .scopeConflict => "scope_conflict"
  | .staleOwner => "stale_owner"
  | .wrongClaim => "wrong_claim"
  | .referenceConflict => "reference_conflict"
  | .settlementConflict => "settlement_conflict"
  | .notAdmitted => "not_admitted"
  | .notSettled => "not_settled"

def Reply.text : Reply → String
  | .repeated => "repeated"
  | .equivalent => "equivalent"
  | .granted c => s!"granted:host-{c.owner}:{c.fence}"
  | .claimed c => s!"claimed:host-{c.owner}:{c.fence}"
  | .settled => "settled"
  | .unknown => "unknown"
  | .recorded => "recorded"
  | .refused why => s!"refused:{why.text}"

def Fate.text : Fate → String
  | .returned => "returned"
  | .lost => "lost"
  | .rolledBack => "rolled_back"

def Call.json : Call → String
  | .prepareAgain sameId => array [quote "prepare", toString sameId]
  | .admitAs inScope owner => array [quote "admit", toString inScope, named "host" owner]
  | .accept c ref =>
    array [quote "accept", named "host" c.owner, toString c.fence, named "request" ref]
  | .settle c ok receipt =>
    array [quote "settle", named "host" c.owner, toString c.fence,
      quote (if ok then "succeeded" else "failed"), named "receipt" receipt]
  | .recover owner => array [quote "recover", named "host" owner]
  | .reconcile c verdict evidence =>
    array [quote "reconcile", named "host" c.owner, toString c.fence, quote verdict.phase.text,
      optional "receipt" verdict.receipt, named "evidence" evidence]
  | .deliver => array [quote "deliver"]

def World.json (w : World) : String :=
  array [quote w.row.phase.text, optional "host" w.row.owner, toString w.row.fence,
    optional "request" w.row.providerRef, optional "receipt" w.row.receipt,
    optional "evidence" w.row.evidence, toString w.row.delivered, toString w.grants]

/-- One call with its fate, the answer heard, whether anything changed, and the world after it. -/
def stepJson (w : World) (e : Event) : String :=
  array [e.call.json, quote e.fate.text,
    quote (((answer w e).map Reply.text).getD "no answer"),
    toString (step w e != w), (step w e).json]

def traceJson (w : World) : List Event → List String
  | [] => []
  | e :: es => stepJson w e :: traceJson (step w e) es

/-- Both owners with the previous, the current and the next fence. -/
def claimsNear (r : Row) : List Claim :=
  let fences : List Nat := if r.fence = 0 then [0, 1] else [r.fence - 1, r.fence, r.fence + 1]
  fences.map (fun fence => Claim.mk 1 fence) ++ fences.map (fun fence => Claim.mk 2 fence)

/-- A small alphabet with an equal and a different value for everything the ledger compares. -/
def callsNear (r : Row) : List Call :=
  let unclaimed : List Call := [
    .prepareAgain true, .prepareAgain false,
    .admitAs true 1, .admitAs true 2, .admitAs false 1,
    .recover 1, .recover 2, .deliver]
  let claimed : List Call := (claimsNear r).flatMap fun c => [
    .accept c 1, .accept c 2,
    .settle c true 1, .settle c true 2, .settle c false 1,
    .reconcile c (.succeeded 1) 1, .reconcile c (.succeeded 1) 2, .reconcile c (.succeeded 2) 1,
    .reconcile c (.failed 1) 1, .reconcile c .absent 1, .reconcile c .absent 2]
  unclaimed ++ claimed

def fates : List Fate := [.returned, .lost, .rolledBack]

abbrev Node := World × List Event

/-- Every world within `depth` calls of the start, each with one shortest path to it. -/
def explore (depth : Nat) : Array Node := Id.run do
  let mut nodes : Array Node := #[(start, [])]
  let mut explored := 0
  for _ in List.range depth do
    let frontier := nodes.extract explored nodes.size
    explored := nodes.size
    for (world, path) in frontier do
      for call in callsNear world.row do
        let event : Event := ⟨call, .returned⟩
        let reached := step world event
        unless reached == world || nodes.any (fun node => node.1 == reached) do
          nodes := nodes.push (reached, path ++ [event])
  return nodes

def witnesses : List (String × List Event) := [
  ("progress", progress),
  ("lost-acknowledgement", lostAcknowledgement),
  ("repeated-recovery", repeatedRecovery),
  ("rolled-back-grant", rolledBackGrant)]

/-- Prints each reachable world once, followed by every nearby call with every fate. -/
def emit (depth : Nat) : IO Unit := do
  IO.println (array [quote "lean", quote Lean.versionString, start.json])
  for (name, events) in witnesses do
    IO.println (array [quote "witness", quote name, array (traceJson start events)])
  let nodes := explore (depth - 1)
  let mut traces := 0
  for (world, path) in nodes do
    IO.println (array [quote "prefix", array (traceJson start path)])
    for call in callsNear world.row do
      for fate in fates do
        IO.println (array [quote "last", stepJson world ⟨call, fate⟩])
        traces := traces + 1
  IO.println (array [quote "end", toString witnesses.length, toString nodes.size, toString traces])

end Operation

def main (args : List String) : IO UInt32 := do
  match args.head?.bind (fun text => text.toNat?) with
  | some depth =>
    Operation.emit depth
    return 0
  | none =>
    IO.eprintln "The first argument must be the trace depth"
    return 2

#print axioms Operation.grant_once
#print axioms Operation.delivery_follows_settlement
#print axioms Operation.stale_refused
#print axioms Operation.fenced_forever
#print axioms Operation.settlement_final
#print axioms Operation.unknown_needs_evidence
#print axioms Operation.silence_is_ambiguous
#print axioms Operation.progress_witness
#print axioms Operation.lost_acknowledgement_witness
#print axioms Operation.repeated_recovery_witness
