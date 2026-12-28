---- MODULE Messages ----
EXTENDS Naturals, FiniteSets, TLC

LOCAL INSTANCE Sequences
CONSTANT Limit
VARIABLES last, log, toast, unread, opened
vars == <<last,log,toast,unread,opened>>
Init == /\ last = 0 /\ log = <<>> /\ toast = 0 /\ unread = FALSE /\ opened = FALSE
Notify ==
    /\ last < Limit + 2 /\ last' = last + 1
    /\ log' = <<last'>> \o (IF Len(log) = Limit THEN SubSeq(log,1,Limit-1) ELSE log)
    /\ toast' = IF opened THEN 0 ELSE last'
    /\ unread' = ~opened /\ UNCHANGED opened
Show == /\ opened' = TRUE /\ unread' = FALSE /\ toast' = 0 /\ UNCHANGED <<last,log>>
Close == /\ opened' = FALSE /\ UNCHANGED <<last,log,unread,toast>>
Dismiss == /\ toast # 0 /\ toast' = 0 /\ UNCHANGED <<last,log,unread,opened>>
Remove == /\ opened /\ \E id \in 1..last : log' = SelectSeq(log,LAMBDA i : i # id)
          /\ UNCHANGED <<last,toast,unread,opened>>
Clear == /\ log' = <<>> /\ toast' = 0 /\ unread' = FALSE /\ UNCHANGED <<opened,last>>
Next == Notify \/ Show \/ Close \/ Remove \/ Clear \/ Dismiss
Spec == Init /\ [][Next]_vars /\ WF_vars(Dismiss)
Recent == /\ Len(log) <= Limit
          /\ \A i \in 2..Len(log) : log[i-1] > log[i]
Visible == /\ (opened => ~unread /\ toast = 0)
           /\ (toast # 0 => unread /\ Len(log) > 0 /\ Head(log) = toast)
           /\ (unread => log # <<>>)
Expires == (toast # 0) ~> (toast = 0)

====
