---- MODULE Moves ----
EXTENDS Naturals, FiniteSets, TLC

\* 0 is the root. 1 and 2 are folders, 3 is a leaf.
Nodes == {1,2,3}
Folders == {0,1,2}
VARIABLE parent
Init == parent = [i \in 0..3 |-> 0]
Ancestors(i) == {parent[i],parent[parent[i]],parent[parent[parent[i]]]}
Roots(ids) == {i \in ids : Ancestors(i) \cap ids = {}}
Move(ids,target) ==
    LET moving == Roots(ids)
        removed == {i \in Nodes : i \in moving \/ Ancestors(i) \cap moving # {}}
    IN /\ target \notin removed
       /\ parent' = [i \in 0..3 |-> IF i \in moving THEN target ELSE parent[i]]
Next == \E ids \in SUBSET Nodes, target \in Folders : ids # {} /\ Move(ids,target)
Forest == /\ parent \in [0..3 -> Folders] /\ parent[0] = 0
          /\ \A i \in Nodes : i \notin Ancestors(i) /\ 0 \in Ancestors(i)

====
