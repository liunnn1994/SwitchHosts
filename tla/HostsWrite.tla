---- MODULE HostsWrite ----
EXTENDS Naturals, FiniteSets, TLC

\* The checkpoint is a blocking disk operation. Edits during it are observable.
VARIABLES mode, approved, phase, outside, managed, backup, history
vars == <<mode, approved, phase, outside, managed, backup, history>>
Init == /\ mode \in {"append","overwrite"} /\ approved \in BOOLEAN
        /\ phase = "read" /\ outside = "original" /\ managed \in {"old","new"}
        /\ backup = FALSE /\ history = 0
Prepare ==
    /\ phase = "read"
    /\ phase' = CASE mode = "overwrite" /\ ~approved -> "rejected"
                    [] mode = "append" /\ managed = "new" -> "unchanged"
                    [] OTHER -> "checkpoint"
    /\ backup' = (phase' = "checkpoint")
    /\ UNCHANGED <<mode, approved, outside, managed, history>>
Edit == /\ phase = "checkpoint" /\ outside = "original"
        /\ outside' = "external"
        /\ UNCHANGED <<mode, approved, phase, managed, backup, history>>
Write == /\ phase = "checkpoint"
         /\ IF outside = "external"
            THEN /\ phase' = "conflict" /\ UNCHANGED <<managed, outside, history>>
            ELSE /\ phase' = "written" /\ managed' = "new"
                 /\ outside' = IF mode = "append" THEN "original" ELSE "empty"
                 /\ history' = history + 1
         /\ UNCHANGED <<mode, approved, backup>>
Done == phase \notin {"read","checkpoint"}
Next == Prepare \/ Edit \/ Write \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Prepare) /\ WF_vars(Write)
Protected == /\ (outside = "empty" => mode = "overwrite" /\ approved)
             /\ (phase = "written" => backup /\ managed = "new")
             /\ history = (IF phase = "written" THEN 1 ELSE 0)
PreserveEdit == [][outside = "external" => outside' = "external"]_vars
Terminates == <>Done

====
