---- MODULE Polling ----
EXTENDS Naturals, FiniteSets, TLC

\* Journal creation and acceptance need not change the data version or file.
None == 3
Waiting == 4
Short == 5
VARIABLES server, display, sent, reply, blocked, applied
vars == <<server,display,sent,reply,blocked,applied>>
Init == /\ server = 0 /\ display = 0 /\ sent = 0 /\ reply = None
        /\ blocked = FALSE /\ applied = FALSE
Pending(s) == s = 1
Change == /\ server < 2 /\ server' = server + 1
          /\ UNCHANGED <<display,sent,reply,blocked,applied>>
Start == /\ ~blocked /\ reply = None
         /\ sent' = display /\ reply' = Waiting
         /\ UNCHANGED <<server,display,blocked,applied>>
Read == /\ reply = Waiting
        /\ reply' = IF Pending(server) \/ Pending(sent) THEN server ELSE Short
        /\ UNCHANGED <<server,display,sent,blocked,applied>>
Receive ==
    /\ reply \notin {Waiting,None}
    /\ applied' = (~blocked /\ sent = display /\ reply # Short)
    /\ display' = IF applied' THEN reply ELSE display
    /\ reply' = None /\ UNCHANGED <<server,sent,blocked>>
Interact == /\ blocked' = ~blocked /\ UNCHANGED <<server,display,sent,reply,applied>>
Sync == /\ display' = server /\ UNCHANGED <<server,sent,reply,blocked,applied>>
Next == Change \/ Start \/ Read \/ Receive \/ Interact \/ Sync
Spec == Init /\ [][Next]_vars /\ WF_vars(Start) /\ WF_vars(Read) /\ WF_vars(Receive)
NoRegression == [][display' >= display]_vars
NoInterruption == [][(blocked /\ Receive) => display' = display]_vars
Converges == (<>[](~blocked)) => <>[](Pending(display) = Pending(server))

====
