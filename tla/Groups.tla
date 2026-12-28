---- MODULE Groups ----
EXTENDS Naturals, FiniteSets, TLC

LOCAL INSTANCE Sequences
\* Ordered DFS is compared with an independent transitive-closure calculation.
Nodes == {1,2,3,4}
Leaves == {1,2}
GroupsSet == {3,4}
VARIABLES links, roots, todo, seen, output
vars == <<links, roots, todo, seen, output>>
Edges(n) == IF n \in GroupsSet THEN links[n] ELSE {}
Expand(S) == S \cup UNION {Edges(i) : i \in S}
Expected == Expand(Expand(roots)) \cap Leaves
Order(S) == SelectSeq(<<1,2,3,4>>, LAMBDA i : i \in S)
Init == /\ links \in [GroupsSet -> SUBSET Nodes]
        /\ roots \in SUBSET Nodes /\ todo = Order(roots)
        /\ seen = {} /\ output = <<>>
Visit ==
    /\ todo # <<>>
    /\ LET n == Head(todo)
       IN /\ todo' = IF n \in seen THEN Tail(todo) ELSE Order(Edges(n)) \o Tail(todo)
          /\ output' = IF n \in Leaves \ seen THEN Append(output,n) ELSE output
          /\ seen' = seen \cup {n}
    /\ UNCHANGED <<links,roots>>
Next == Visit \/ (todo = <<>> /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Visit)
Results == {output[i] : i \in DOMAIN output}
ExactlyOnce == /\ Cardinality(Results) = Len(output)
               /\ Results \subseteq Expected
               /\ (todo = <<>> => Results = Expected)
Terminates == <>(todo = <<>>)

====
