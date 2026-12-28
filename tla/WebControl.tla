---- MODULE WebControl ----
EXTENDS Naturals, FiniteSets, TLC

\* One allowed and one other address, two independent allow lists and two starts.
VARIABLES epoch, status, listeners, peers, token, client, password, accepted
vars == <<epoch,status,listeners,peers,token,client,password,accepted>>
Addresses == {"local","other"}
Lists == {{"local"},{"other"},Addresses}
Init == /\ epoch = 0 /\ status = "off" /\ token = 0 /\ client = 0
        /\ listeners = {"local"} /\ peers = {"local"} /\ password = FALSE
        /\ accepted = FALSE
Configure == /\ status = "off" /\ listeners' \in Lists /\ peers' \in Lists
             /\ password' \in BOOLEAN
             /\ UNCHANGED <<epoch,status,token,client,accepted>>
Start(ok) ==
    /\ status = "off" /\ epoch < 2
    /\ IF ok THEN /\ epoch' = epoch + 1 /\ token' = epoch' /\ status' = "on"
       ELSE UNCHANGED <<epoch,token,status>>
    /\ UNCHANGED <<listeners,peers,password,client,accepted>>
Stop == /\ status = "on" /\ status' = "draining" /\ token' = 0
        /\ accepted' = FALSE /\ UNCHANGED <<epoch,listeners,peers,password,client>>
Drain == /\ status = "draining" /\ status' = "off"
         /\ UNCHANGED <<epoch,listeners,peers,password,token,client,accepted>>
Request(host,peer,origin,credential) ==
    LET permit == host \in listeners /\ peer \in peers /\ origin
        valid == IF password THEN credential = "password" ELSE credential = "code"
        login == credential # "session"
    IN /\ status = "on"
       /\ client' = IF login /\ permit /\ valid THEN token ELSE client
       /\ accepted' = permit /\ ~login /\ client = token
       /\ UNCHANGED <<epoch,status,listeners,peers,password,token>>
Next == Configure \/ (\E ok \in BOOLEAN : Start(ok)) \/ Stop \/ Drain
        \/ (\E h,p \in Addresses, o \in BOOLEAN, c \in {"wrong","code","password","session"} :
            Request(h,p,o,c))
Spec == Init /\ [][Next]_vars /\ WF_vars(Drain)
Revoked == /\ (status = "on" => token = epoch /\ token > 0)
           /\ (status # "on" => token = 0)
           /\ (accepted => client = epoch /\ status = "on")
Reject == [][\A h,p \in Addresses, o \in BOOLEAN, c \in {"wrong","code","password","session"} :
    (Request(h,p,o,c) /\ (~o \/ h \notin listeners \/ p \notin peers
      \/ c = "wrong" \/ (password /\ c = "code") \/ (~password /\ c = "password")
      \/ (c = "session" /\ client # epoch)))
        => (~accepted' /\ client' = client)]_vars
Stops == (status = "draining") ~> (status = "off")

====
