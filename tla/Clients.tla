---- MODULE Clients ----
EXTENDS Naturals, FiniteSets, TLC, Sequences

\* Desktop and Web each submit an optimistic draft and toggle as one operation.
C == {"desktop","web"}
VARIABLES rev, text, enabled, disk, base, draft, writes, syncs
vars == <<rev,text,enabled,disk,base,draft,writes,syncs>>
Init == /\ rev = 0 /\ text = "original" /\ enabled = FALSE /\ disk = "empty"
        /\ base = [c \in C |-> 0] /\ draft = [c \in C |-> "original"]
        /\ writes = <<>> /\ syncs = [c \in C |-> 0]
Sync(c) == /\ syncs[c] < 1
           /\ base' = [base EXCEPT ![c] = rev]
           /\ syncs' = [syncs EXCEPT ![c] = @ + 1]
           /\ UNCHANGED <<rev,text,enabled,disk,draft,writes>>
Reload(c) == /\ draft' = [draft EXCEPT ![c] = text]
             /\ base' = [base EXCEPT ![c] = rev]
             /\ UNCHANGED <<rev,text,enabled,disk,writes,syncs>>
Submit(c,ok) ==
    /\ rev < 3
    /\ IF base[c] = rev /\ draft[c] = text /\ ok
       THEN /\ rev' = rev + 1 /\ enabled' = ~enabled /\ text' = c
            /\ disk' = IF enabled' THEN c ELSE "empty"
            /\ writes' = Append(writes,[version |-> base[c], old |-> draft[c], value |-> c])
            /\ base' = [base EXCEPT ![c] = rev'] /\ draft' = [draft EXCEPT ![c] = c]
       ELSE UNCHANGED <<rev,text,enabled,disk,base,draft,writes>>
    /\ UNCHANGED syncs
Next == \E c \in C : Sync(c) \/ Reload(c) \/ (\E ok \in BOOLEAN : Submit(c,ok))
Serial == /\ Len(writes) = rev
          /\ \A i \in 1..rev : /\ writes[i].version = i-1
                               /\ writes[i].old = IF i = 1 THEN "original" ELSE writes[i-1].value
Atomic == /\ disk = (IF enabled THEN text ELSE "empty")
          /\ enabled = (rev % 2 = 1)
          /\ text = (IF rev = 0 THEN "original" ELSE writes[rev].value)

====
