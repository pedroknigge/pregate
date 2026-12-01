---------------------------- MODULE Approval ----------------------------
\* A small state machine for the contract approval boundary.
\*
\* Code under study:
\*   src/approval.ts            approve(), pendingContract(), finishContract()
\*   src/approval-command.ts    approvePending(), applyReviewedProposal()
\*   src/proposal.ts            proposeContract(), readProposal(), discardProposal()
\*   src/pending-review.ts      approvalCode(), currentProposal()
\*   src/consent.ts             enable(), disable(), disableProject(), enabled()
\*   src/loosening.ts           recordApproval(), loosening(), acceptedByEnvironment()
\*
\* The model is deliberately finite.  The configuration bounds it to two presets
\* ("strong" and "weak"), two engine pins, and at most two applications.
\*
\* Assumptions that keep the model honest:
\*   - approve(d) is the human confirmation inside `pregate approve`.  It is not
\*     an agent action.  apply(d) is the write that follows in that same command
\*     (or in finishContract() for a recorded approval).  Modelling them as two
\*     steps exposes the write window; it does not claim a human is present at
\*     the second step.
\*   - a proposal is one pending review per root.  A new proposal replaces the
\*     earlier one, so any outstanding approval is dropped.
\*   - the digest binds preset and activation intent.  The engine pin is checked
\*     separately at approve and apply, as validateReviewedProposal() does.
\*   - an explicitly activating apply follows enable(root), which writes the
\*     worktree and repository consent records and clears either disable.  The
\*     model does not cover re-enabling with `pregate enable --yes` from a
\*     disabled scope; that path is noted in README.md as a caveat.
\* ---------------------------------------------------------------------------

EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Presets, Engines, MaxApplied

Digests == Presets \X BOOLEAN
Locks == Presets \X Engines

\* Only the order of the two presets matters: "weak" is a loosening of "strong".
Strength(p) == CASE p = "strong" -> 1 [] p = "weak" -> 0 [] OTHER -> 0
Weaker(a, b) == Strength(a) < Strength(b)
presetOf(d) == d[1]

NoProposal == [has |-> FALSE]
Proposal(p, e, a) ==
  [has |-> TRUE,
   preset |-> p,
   engine |-> e,
   activate |-> a,
   digest |-> <<p, a>>]

VARIABLES
  preset, lock, consent, disabled, pending, approved, applied, appliedLog,
  everApproved, enginePin, consentSource

vars == <<preset, lock, consent, disabled, pending, approved, applied,
          appliedLog, everApproved, enginePin, consentSource>>

Init ==
  /\ preset = "strong"
  /\ lock = <<"strong", "e0">>
  /\ consent = "inactive"
  /\ disabled = "none"
  /\ pending = NoProposal
  /\ approved = {}
  /\ applied = {}
  /\ appliedLog = <<>>
  /\ everApproved = {}
  /\ enginePin = "e0"
  /\ consentSource = "none"

\* An agent prepares a review.  It writes no contract, changes no consent, and
\* replaces any earlier review.  The replacement is why approved is reset: the
\* earlier approval code no longer names the pending proposal.
Propose(p, a) ==
  /\ p \in Presets
  /\ a \in BOOLEAN
  /\ pending' = Proposal(p, enginePin, a)
  /\ approved' = {}
  /\ UNCHANGED <<preset, lock, consent, disabled, applied, appliedLog,
                 everApproved, enginePin, consentSource>>

\* The human confirms the exact pending digest.  A review prepared by another
\* engine cannot be confirmed: validateReviewedProposal() rejects it first.
Approve(d) ==
  /\ pending.has
  /\ d \in Digests
  /\ d = pending.digest
  /\ pending.engine = enginePin
  /\ approved' = {d}
  /\ everApproved' = everApproved \cup {d}
  /\ consentSource' = IF pending.activate THEN "human" ELSE consentSource
  /\ UNCHANGED <<preset, lock, consent, disabled, pending, applied, appliedLog,
                 enginePin>>

\* The write.  It re-checks the digest, the outstanding approval, and the
\* engine pin.  The proposal is consumed: a second apply of the same digest has
\* no pending review.  An activating proposal follows enable(root), which writes
\* the worktree and repository consent records: it clears either disable.
Apply(d) ==
  /\ pending.has
  /\ d \in Digests
  /\ d = pending.digest
  /\ d \in approved
  /\ pending.engine = enginePin
  /\ d \notin applied
  /\ Len(appliedLog) < MaxApplied
  /\ preset' = pending.preset
  /\ lock' = <<pending.preset, pending.engine>>
  /\ applied' = applied \cup {d}
  /\ appliedLog' = Append(appliedLog, d)
  /\ pending' = NoProposal
  /\ approved' = {}
  /\ consent' = IF pending.activate THEN "active" ELSE consent
  /\ disabled' = IF pending.activate THEN "none" ELSE disabled
  /\ consentSource' = IF pending.activate THEN "human" ELSE consentSource
  /\ UNCHANGED <<everApproved, enginePin>>

\* `pregate enable` is a human command.
EnableHuman ==
  /\ consent' = "active"
  /\ disabled' = "none"
  /\ consentSource' = "human"
  /\ UNCHANGED <<preset, lock, pending, approved, applied, appliedLog,
                 everApproved, enginePin>>

\* `pregate disable` is a human command for this worktree.
DisableHuman ==
  /\ consent' = "inactive"
  /\ disabled' = "worktree"
  /\ consentSource' = "none"
  /\ UNCHANGED <<preset, lock, pending, approved, applied, appliedLog,
                 everApproved, enginePin>>

\* `pregate disable --project` is a human command for every worktree.
DisableProject ==
  /\ consent' = "inactive"
  /\ disabled' = "project"
  /\ consentSource' = "none"
  /\ UNCHANGED <<preset, lock, pending, approved, applied, appliedLog,
                 everApproved, enginePin>>

\* `pregate update` moves the engine pin.  A pending review prepared by the old
\* engine remains on disk, but approve/apply now refuse it.
UpdateEngine(e) ==
  /\ e \in Engines
  /\ enginePin' = e
  /\ UNCHANGED <<preset, lock, consent, disabled, pending, approved, applied,
                 appliedLog, everApproved, consentSource>>

Next ==
  \/ \E p \in Presets, a \in BOOLEAN : Propose(p, a)
  \/ \E d \in Digests : Approve(d)
  \/ \E d \in Digests : Apply(d)
  \/ EnableHuman
  \/ DisableHuman
  \/ DisableProject
  \/ \E e \in Engines : UpdateEngine(e)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ preset \in Presets
  /\ lock \in Locks
  /\ consent \in {"inactive", "active"}
  /\ disabled \in {"none", "worktree", "project"}
  /\ pending.has \in BOOLEAN
  /\ (pending.has =>
        (/\ pending.preset \in Presets
         /\ pending.engine \in Engines
         /\ pending.activate \in BOOLEAN
         /\ pending.digest \in Digests))
  /\ approved \subseteq Digests
  /\ applied \subseteq Digests
  /\ appliedLog \in Seq(Digests)
  /\ everApproved \subseteq Digests
  /\ enginePin \in Engines
  /\ consentSource \in {"none", "human"}

\* Every applied digest was approved by a human at some earlier point.
AppliedImpliesApproved == applied \subseteq everApproved

\* Consent is active only while a human action owns it.
ConsentOnlyByHuman == consent = "active" => consentSource = "human"

\* The applied lock is the lock compiled from the applied preset.  The second
\* component records the engine that compiled it; a later updateEngine() does
\* not rewrite the project lock.
LockMatchesAppliedPreset == lock[1] = preset

\* A weakening step has an approval for its exact digest.  (This is a corollary
\* of AppliedImpliesApproved here; it is stated separately because it is the
\* property the loosening checks rely on.)
NoLooseningWithoutApproval ==
  \A i \in 2..Len(appliedLog) :
    Weaker(presetOf(appliedLog[i]), presetOf(appliedLog[i - 1])) =>
      appliedLog[i] \in everApproved

\* Each digest applies at most once.
NoReplay ==
  \A i, j \in 1..Len(appliedLog) : i < j => appliedLog[i] # appliedLog[j]

\* A disabled scope never also reports active consent.  An explicitly
\* activating review clears the disable before consent becomes active.
DisabledNoApply == disabled # "none" => consent = "inactive"

============================================================================
