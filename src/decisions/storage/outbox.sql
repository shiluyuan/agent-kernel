-- outbox.enqueue
INSERT INTO ak_host_v1_outbox
  (outbox_id,owner_id,session_id,seq,topic,payload,status,attempts,available_at,created_at)
VALUES(?,?,?,?,?,?,'pending',0,@clock,@clock)
ON CONFLICT(owner_id,session_id,seq) DO NOTHING

-- outbox.ready
SELECT * FROM ak_host_v1_outbox
WHERE status='pending' AND available_at <= @clock
ORDER BY owner_id,session_id,seq LIMIT ?@lock

-- outbox.pending
SELECT * FROM ak_host_v1_outbox
WHERE status='pending' AND available_at <= @clock
ORDER BY owner_id,session_id,seq LIMIT ?

-- outbox.claim
UPDATE ak_host_v1_outbox SET status='claimed', claimed_by=?, claimed_at=@clock
WHERE outbox_id=? AND status='pending'
RETURNING outbox_id

-- outbox.ack
UPDATE ak_host_v1_outbox SET status='delivered', claimed_by=NULL, claimed_at=NULL
WHERE outbox_id=? AND status='claimed' AND claimed_by=?
RETURNING outbox_id

-- outbox.fail
UPDATE ak_host_v1_outbox
SET status='pending', attempts=attempts+1, available_at=@clock+?, claimed_by=NULL, claimed_at=NULL
WHERE outbox_id=? AND status='claimed' AND claimed_by=?
RETURNING outbox_id

-- outbox.read
SELECT * FROM ak_host_v1_outbox WHERE outbox_id=?
