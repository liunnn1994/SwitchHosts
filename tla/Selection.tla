---- MODULE Selection ----
EXTENDS Naturals, FiniteSets, TLC
LOCAL INSTANCE Json

\* One folder, two children, one sibling. Mode 0 inherits the root choice.
VARIABLES global, mode, parent, active, sibling
vars == <<global, mode, parent, active, sibling>>
Kids == {1,2}
Single == mode = 1 \/ (mode = 0 /\ global = 1)
Init == /\ global \in {1,2} /\ mode \in 0..2
        /\ parent = FALSE /\ active = {} /\ sibling = FALSE
Cascade(on) == IF Single THEN active ELSE IF on THEN Kids ELSE {}
ToggleParent ==
    /\ parent' = ~parent /\ active' = Cascade(parent')
    /\ sibling' = IF parent' /\ global = 1 THEN FALSE ELSE sibling
    /\ UNCHANGED <<global, mode>>
ToggleSibling ==
    /\ sibling' = ~sibling
    /\ IF sibling' /\ global = 1
       THEN /\ parent' = FALSE /\ active' = Cascade(FALSE)
       ELSE UNCHANGED <<parent, active>>
    /\ UNCHANGED <<global, mode>>
ToggleKid(i) ==
    LET on == i \notin active
        toggled == IF on THEN active \cup {i} ELSE active \ {i}
    IN /\ active' = IF on /\ Single THEN {i} ELSE toggled
       /\ parent' = IF Single THEN parent ELSE toggled = Kids
       /\ UNCHANGED <<global, mode, sibling>>
Flags == <<parent, sibling, 1 \in active, 2 \in active>>
Trace(i) == PrintT(ToJson(<<global,mode,Flags,i,Flags'>>))
Next == (ToggleParent /\ Trace(0)) \/ (ToggleSibling /\ Trace(1))
        \/ (\E i \in Kids : ToggleKid(i) /\ Trace(i+1))
Exclusive == Single => Cardinality(active) <= 1
MultiParent == ~Single => parent = (active = Kids)

====
