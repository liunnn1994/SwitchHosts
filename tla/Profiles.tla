---- MODULE Profiles ----
EXTENDS Naturals, FiniteSets, TLC

\* A and B are local/remote sources. I is a fresh imported copy of A.
Sources == {"A","B","I"}
VARIABLES live, trash, contents, on, auto, imported, confirmed
vars == <<live,trash,contents,on,auto,imported,confirmed>>
Init == /\ live = {"A","B"} /\ contents = live /\ trash = {}
        /\ on \in SUBSET live /\ auto = {"B"} /\ imported = FALSE /\ confirmed = FALSE
Import(replace) ==
    /\ ~imported /\ imported' = TRUE
    /\ live' = IF replace THEN {"I"} ELSE live \cup {"I"}
    /\ trash' = IF replace THEN trash \cup live ELSE trash
    /\ contents' = contents \cup {"I"}
    /\ on' = IF replace THEN {} ELSE on
    /\ UNCHANGED <<auto,confirmed>>
Delete(i) == /\ i \in live /\ live' = live \ {i} /\ trash' = trash \cup {i}
             /\ on' = on \ {i} /\ UNCHANGED <<contents,auto,imported,confirmed>>
Restore(i) == /\ i \in trash /\ trash' = trash \ {i} /\ live' = live \cup {i}
              /\ UNCHANGED <<contents,on,auto,imported,confirmed>>
Purge(ids) == /\ ids \subseteq trash /\ ids # {} /\ trash' = trash \ ids
              /\ contents' = contents \ ids /\ auto' = auto \ ids
              /\ UNCHANGED <<live,on,imported,confirmed>>
Enable(i) == /\ i \in live /\ on' = on \cup {i}
             /\ UNCHANGED <<live,trash,contents,auto,imported,confirmed>>
Manual == /\ "I" \in live /\ auto' = auto \cup {"I"} /\ confirmed' = TRUE
          /\ UNCHANGED <<live,trash,contents,on,imported>>
Next == (\E b \in BOOLEAN : Import(b)) \/ Manual \/ (\E ids \in SUBSET trash : Purge(ids))
        \/ (\E i \in Sources : Delete(i) \/ Restore(i) \/ Enable(i))
        \/ (contents = {} /\ imported /\ UNCHANGED vars)
Ownership == /\ live \cap trash = {} /\ live \cup trash = contents
             /\ on \subseteq live /\ auto \subseteq contents
SafeImport == "I" \in auto => confirmed
DisabledOnArrival == [][(live' \ live) \cap on' = {}]_vars
Spec == Init /\ [][Next]_vars

====
