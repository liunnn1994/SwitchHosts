---- MODULE DnsBatch ----
EXTENDS Naturals, FiniteSets, TLC

\* Three domains, two workers and one deadline. A stale address belongs to its own name.
Names == 1..3
VARIABLES cached, queue, running, resolved, stale, failed, expired
vars == <<cached,queue,running,resolved,stale,failed,expired>>
Init == /\ cached \in SUBSET Names /\ queue = Names /\ running = {}
        /\ resolved = {} /\ stale = {} /\ failed = {} /\ expired = FALSE
Start(i) == /\ i \in queue /\ Cardinality(running) < 2
            /\ queue' = queue \ {i} /\ running' = running \cup {i}
            /\ UNCHANGED <<cached,resolved,stale,failed,expired>>
Miss(ids) == /\ stale' = stale \cup (ids \cap cached)
             /\ failed' = failed \cup (ids \ cached)
Finish(i) == /\ i \in running /\ running' = running \ {i}
             /\ (\/ /\ resolved' = resolved \cup {i} /\ UNCHANGED <<stale,failed>>
                 \/ /\ Miss({i}) /\ UNCHANGED resolved)
             /\ UNCHANGED <<cached,queue,expired>>
Done == queue \cup running = {}
Timeout == /\ ~Done /\ expired' = TRUE /\ Miss(queue \cup running)
           /\ queue' = {} /\ running' = {} /\ UNCHANGED <<cached,resolved>>
Next == Timeout \/ (\E i \in Names : Start(i) \/ Finish(i)) \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Timeout)
Partition == /\ Cardinality(running) <= 2
             /\ queue \cup running \cup resolved \cup stale \cup failed = Names
             /\ Cardinality(queue) + Cardinality(running) + Cardinality(resolved)
                + Cardinality(stale) + Cardinality(failed) = Cardinality(Names)
CacheSafe == /\ stale \subseteq cached /\ failed \cap cached = {}
             /\ (expired => Done)
             /\ (Done => resolved \cup stale = resolved \cup cached)
Terminates == <>Done

====
