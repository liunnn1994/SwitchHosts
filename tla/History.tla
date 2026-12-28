---- MODULE History ----
EXTENDS Naturals, FiniteSets, TLC

LOCAL INSTANCE Sequences
VARIABLES history, limit, disabled, last
vars == <<history,limit,disabled,last>>
Init == /\ history = <<>> /\ limit = 3 /\ disabled = FALSE /\ last = 0
Trim(h,n) == IF Len(h) > n THEN SubSeq(h,1,n) ELSE h
Write == /\ last < 4 /\ last' = last + 1
         /\ history' = IF disabled THEN history ELSE Trim(<<last>> \o history,limit)
         /\ UNCHANGED <<limit,disabled>>
Configure(n,confirm) ==
    /\ n >= Len(history) \/ confirm
    /\ limit' = n /\ disabled' \in BOOLEAN
    /\ history' = Trim(history,n) /\ UNCHANGED last
Remove == /\ \E i \in 1..Len(history) :
              history' = SubSeq(history,1,i-1) \o SubSeq(history,i+1,Len(history))
          /\ UNCHANGED <<last,limit,disabled>>
Clear == /\ history' = <<>> /\ UNCHANGED <<last,limit,disabled>>
Next == Write \/ Remove \/ Clear \/ (\E n \in 1..3, b \in BOOLEAN : Configure(n,b))
Spec == Init /\ [][Next]_vars
Bounded == /\ Len(history) <= limit
           /\ \A i \in 1..Len(history) : history[i] < last
           /\ \A i \in 2..Len(history) : history[i-1] > history[i]
Snapshot == [][last' > last => IF disabled THEN history' = history ELSE Head(history') = last]_vars

====
