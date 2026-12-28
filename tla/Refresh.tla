---- MODULE Refresh ----
EXTENDS Naturals, FiniteSets, TLC

\* The scheduler scans once, then runs subscriptions sequentially.
VARIABLES rev, due, job, base, data, manual, invalid
vars == <<rev, due, job, base, data, manual, invalid>>
Init == /\ rev = 0 /\ due = TRUE /\ job = "none" /\ base = 0
        /\ data = "old" /\ manual = FALSE /\ invalid = FALSE
Scan == /\ due /\ job = "none" /\ job' = "queued"
        /\ UNCHANGED <<rev, due, base, data, manual, invalid>>
Manual == /\ ~manual /\ rev' = rev + 1 /\ manual' = TRUE
          /\ data' = "manual" /\ due' = FALSE
          /\ UNCHANGED <<job, base, invalid>>
Dispatch == /\ job = "queued" /\ base' = rev
            /\ job' = IF due THEN "fetch" ELSE "done"
            /\ invalid' = (job' = "fetch" /\ ~due)
            /\ UNCHANGED <<rev, due, data, manual>>
Complete(ok) ==
    /\ job = "fetch" /\ job' = "done"
    /\ IF ok /\ base = rev
       THEN /\ data' = "remote" /\ rev' = rev + 1 /\ due' = FALSE
       ELSE UNCHANGED <<rev, due, data>>
    /\ UNCHANGED <<base, manual, invalid>>
Finish == Complete(TRUE) \/ Complete(FALSE)
Next == Scan \/ Manual \/ Dispatch \/ Finish
        \/ (job \in {"none","done"} /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Dispatch) /\ WF_vars(Finish)
OnlyDue == ~invalid
NoLateOverwrite == manual => data = "manual"
Drains == (job = "queued") ~> (job = "done")

====
