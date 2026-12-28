---- MODULE Recovery ----
EXTENDS Naturals, FiniteSets, TLC

\* Two clients may observe different interrupted writes at the same data revision.
VARIABLES phase, seq, rev, journal, file, seen, stale
vars == <<phase, seq, rev, journal, file, seen, stale>>
Init == /\ phase = "idle" /\ seq = 0 /\ rev = 0 /\ journal = 0
        /\ file = "before" /\ seen = 0 /\ stale = FALSE
Prepare == /\ phase = "idle" /\ journal = 0 /\ seq < 2
           /\ seq' = seq + 1 /\ journal' = seq' /\ phase' = "prepared"
           /\ file' = "before" /\ UNCHANGED <<seen, rev, stale>>
Write == /\ phase = "prepared" /\ file = "before"
         /\ phase' = "written" /\ file' = "expected"
         /\ UNCHANGED <<seq, rev, journal, seen, stale>>
Commit == /\ phase = "written" /\ rev' = rev + 1 /\ phase' = "committed"
          /\ UNCHANGED <<seq, journal, file, seen, stale>>
Crash == /\ phase \in {"prepared","written"} /\ phase' = "idle"
         /\ UNCHANGED <<seq, rev, journal, file, seen, stale>>
External == /\ journal # 0 /\ file' = "external"
            /\ UNCHANGED <<phase, seq, rev, journal, seen, stale>>
Cleanup == /\ phase = "committed" \/ (phase = "idle" /\ journal # 0 /\ file = "before")
           /\ phase' = "idle" /\ journal' = 0
           /\ UNCHANGED <<seq, rev, file, seen, stale>>
Pending == phase = "idle" /\ journal # 0 /\ file # "before"
Inspect == /\ Pending /\ seen' = journal
           /\ UNCHANGED <<phase, seq, rev, journal, file, stale>>
Resolve(reader,restore) ==
    /\ Pending /\ reader = journal
    /\ restore => file = "expected"
    /\ stale' = (reader # journal)
    /\ journal' = 0 /\ file' = IF restore THEN "before" ELSE file
    /\ UNCHANGED <<phase, seq, rev, seen>>
Rollback == /\ phase = "written" /\ file = "expected" /\ phase' = "idle"
            /\ journal' = 0 /\ file' = "before"
            /\ UNCHANGED <<seq, rev, seen, stale>>
Next == Prepare \/ Write \/ Commit \/ Crash \/ External \/ Cleanup \/ Inspect
        \/ Rollback \/ (\E r \in {seen,journal}, b \in BOOLEAN : Resolve(r,b))
        \/ (seq = 2 /\ phase = "idle" /\ journal = 0 /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Cleanup)
NoStaleDecision == ~stale
JournalSafe == /\ rev <= seq /\ (phase # "idle" => journal = seq /\ journal # 0)
               /\ (journal # 0 => journal = seq)
NoExternalRollback == [][(file = "external" /\ journal # 0) => file' = "external"]_vars
CommitClears == (phase = "committed") ~> (phase = "idle")

====
