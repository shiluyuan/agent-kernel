-- turn.previous
SELECT @public FROM ak_host_v1_turns t WHERE owner_id=? AND session_id=? ORDER BY first_seq DESC LIMIT 1

-- op.create
INSERT INTO ak_host_v1_operations (owner_id,session_id,actor_id,request_id,signature,kind,state,run_id,lease_key,receipt,body,reserved,created,expires) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING request_id

-- op.submitted
SELECT * FROM ak_host_v1_operations WHERE lease_key=? AND state='submitted' AND expires>@clock ORDER BY created,request_id LIMIT 20

-- op.waiting
SELECT * FROM ak_host_v1_operations o WHERE o.kind='turn' AND o.state='queued' AND o.expires>@clock
AND NOT EXISTS(SELECT 1 FROM ak_host_v1_sessions s WHERE s.owner_id=o.owner_id AND s.session_id=o.session_id AND s.active_lease IS NOT NULL)
AND NOT EXISTS(SELECT 1 FROM ak_host_v1_operations p WHERE p.owner_id=o.owner_id AND p.session_id=o.session_id AND p.state='queued' AND p.expires>@clock AND
(p.created<o.created OR (p.created=o.created AND (p.actor_id<o.actor_id OR (p.actor_id=o.actor_id AND p.request_id<o.request_id)))))
ORDER BY created,actor_id,request_id LIMIT 32

-- op.dispatch
UPDATE ak_host_v1_operations SET state='dispatching',body=NULL WHERE owner_id=? AND session_id=? AND actor_id=? AND request_id=? AND lease_key=? AND signature=? AND state='submitted' RETURNING request_id

-- session.active
SELECT active_lease FROM ak_host_v1_sessions WHERE owner_id=? AND session_id=?@lock

-- op.settle
UPDATE ak_host_v1_operations SET state=?,receipt=?,body=NULL,
reserved=CASE WHEN ? IN ('rejected','expired') THEN NULL ELSE reserved END
WHERE owner_id=? AND session_id=? AND actor_id=? AND request_id=? AND signature=? AND lease_key=?
AND state='dispatching' AND EXISTS(SELECT 1 FROM ak_host_v1_runs r
WHERE r.lease_key=ak_host_v1_operations.lease_key AND r.status<>'interrupted') RETURNING request_id

-- op.accept
UPDATE ak_host_v1_operations SET state='accepted',body=NULL
WHERE kind='cancel' AND state IN ('dispatching','unconfirmed')
AND EXISTS(SELECT 1 FROM ak_host_v1_runs r WHERE r.lease_key=ak_host_v1_operations.lease_key AND r.status='cancelled')

-- op.recover
UPDATE ak_host_v1_operations SET state=CASE WHEN state='dispatching' THEN 'unconfirmed' ELSE 'expired' END,body=NULL,
reserved=CASE WHEN state='dispatching' THEN reserved ELSE NULL END
WHERE kind<>'injection' AND ((state IN ('submitted','dispatching') AND expires<=@clock)
OR (state='submitted' AND EXISTS(SELECT 1 FROM ak_host_v1_runs r WHERE r.lease_key=ak_host_v1_operations.lease_key AND r.status<>'running')))

-- op.handoff
UPDATE ak_host_v1_operations SET state=?,receipt=?,body=? WHERE owner_id=? AND session_id=? AND actor_id=? AND request_id=? AND state=? RETURNING request_id

-- injection.live
expires>@clock AND (
(lease_key IS NOT NULL AND EXISTS (SELECT 1 FROM ak_host_v1_runs r
WHERE r.lease_key=ak_host_v1_operations.lease_key AND r.status='running'))
OR (lease_key IS NULL AND NOT EXISTS (SELECT 1 FROM ak_host_v1_runs r
WHERE r.owner_id=ak_host_v1_operations.owner_id AND r.session_id=ak_host_v1_operations.session_id
AND r.run_id=ak_host_v1_operations.run_id AND r.status<>'running')))

-- injection.close
SELECT * FROM ak_host_v1_operations WHERE owner_id=? AND session_id=? AND run_id=? AND (lease_key=? OR lease_key IS NULL) AND kind='injection' AND state IN ('submitted','deferred','dispatching','accepted') ORDER BY actor_id,request_id@lock

-- injection.expired
SELECT * FROM ak_host_v1_operations WHERE kind='injection' AND state IN ('submitted','deferred','dispatching','accepted') AND NOT (@live) ORDER BY owner_id,session_id,actor_id,request_id@lock

-- injection.lock
SELECT * FROM ak_host_v1_operations WHERE lease_key=? AND request_id=? AND kind='injection'@lock

-- op.receipt
SELECT *,expires<=@clock AS expired,
CASE WHEN kind='injection' THEN (@live) END AS live,
(SELECT status FROM ak_host_v1_runs r WHERE r.lease_key=ak_host_v1_operations.lease_key) AS run_status
FROM ak_host_v1_operations WHERE owner_id=? AND session_id=? AND actor_id=? AND request_id=?

-- injection.active
SELECT *,(@live) AS live FROM ak_host_v1_operations WHERE owner_id=? AND session_id=? AND actor_id=? AND request_id=? AND kind='injection'@lock

-- injection.inbox
SELECT * FROM ak_host_v1_operations WHERE owner_id=? AND session_id=? AND actor_id=? AND run_id=? AND kind='injection' AND state IN ('submitted','deferred') AND @live ORDER BY created,request_id LIMIT ?

-- queue.advance
UPDATE ak_host_v1_queue_clock SET stamp=? WHERE owner_id=? AND session_id=?

-- queue.lock
SELECT stamp FROM ak_host_v1_queue_clock WHERE owner_id=? AND session_id=?@lock

-- queue.create
INSERT INTO ak_host_v1_queue_clock(owner_id,session_id,stamp) SELECT ?,?,COALESCE(MAX(created),0) FROM ak_host_v1_operations WHERE owner_id=? AND session_id=?
ON CONFLICT(owner_id,session_id) DO UPDATE SET stamp=ak_host_v1_queue_clock.stamp RETURNING stamp

-- queue.expire
UPDATE ak_host_v1_operations SET state='expired',body=NULL,reserved=NULL WHERE owner_id=? AND session_id=? AND state='queued' AND expires<=? RETURNING request_id

-- queue.repair
WITH ranked AS (
  SELECT owner_id,session_id,actor_id,request_id,created,
    ROW_NUMBER() OVER (ORDER BY created,actor_id,request_id) AS slot
  FROM ak_host_v1_operations WHERE owner_id=? AND session_id=? AND state='queued'
), fixed AS (
  SELECT *,slot + MAX(CASE WHEN created>slot THEN created-slot ELSE 0 END)
    OVER (ORDER BY slot ROWS UNBOUNDED PRECEDING) AS stamp FROM ranked
)
UPDATE ak_host_v1_operations AS o SET created=f.stamp FROM fixed f
WHERE o.owner_id=f.owner_id AND o.session_id=f.session_id AND o.actor_id=f.actor_id
AND o.request_id=f.request_id AND o.created<>f.stamp AND o.state='queued'

-- queue.latest
SELECT MAX(created) AS stamp FROM ak_host_v1_operations WHERE owner_id=? AND session_id=? AND state='queued'

-- queue.first
SELECT COALESCE(MIN(created)-1,CAST(? AS BIGINT)) AS stamp FROM ak_host_v1_operations WHERE owner_id=? AND session_id=? AND state='queued'

-- queue.settle
UPDATE ak_host_v1_operations SET state=?,run_id=?,receipt=?,body=NULL WHERE owner_id=? AND session_id=? AND actor_id=? AND request_id=? AND signature=? AND state='queued' AND expires>@clock
AND (actor_id,request_id)=(SELECT actor_id,request_id FROM ak_host_v1_operations WHERE owner_id=? AND session_id=?
AND state='queued' ORDER BY created,actor_id,request_id LIMIT 1) RETURNING request_id

-- queue.sweep
SELECT DISTINCT owner_id AS "ownerId",session_id AS "sessionId" FROM ak_host_v1_operations WHERE state='queued' AND expires<=@clock ORDER BY owner_id,session_id

-- queue.actor
SELECT * FROM ak_host_v1_operations WHERE owner_id=? AND session_id=? AND state='queued' AND actor_id=? ORDER BY created,request_id

-- queue.snapshot
SELECT (SELECT stamp FROM ak_host_v1_queue_clock WHERE owner_id=? AND session_id=?) AS stamp,
EXISTS(SELECT 1 FROM ak_host_v1_operations WHERE owner_id=? AND session_id=? AND state='queued' AND expires<=@clock) AS expired

-- queue.positions
SELECT COUNT(*) AS n, COUNT(DISTINCT created)<>COUNT(*) AS tied,
COALESCE(MAX(CASE WHEN request_id=? THEN slot END),-1) AS origin,
COALESCE(MAX(CASE WHEN request_id=? THEN slot END),-1) AS anchor
FROM (SELECT created,request_id,ROW_NUMBER() OVER (ORDER BY created,request_id)-1 AS slot
FROM ak_host_v1_operations WHERE owner_id=? AND session_id=? AND actor_id=? AND state='queued') AS ranked

-- queue.move
WITH ranked AS (
    SELECT owner_id,session_id,actor_id,request_id,created,
      ROW_NUMBER() OVER (ORDER BY created,request_id)-1 AS slot
    FROM ak_host_v1_operations WHERE owner_id=? AND session_id=? AND actor_id=? AND state='queued'
), rotation AS (
    SELECT CAST(? AS BIGINT) AS lo, CAST(? AS BIGINT) AS pivot, CAST(? AS BIGINT) AS hi
), moved AS (
    SELECT r.owner_id,r.session_id,r.actor_id,r.request_id,d.created
    FROM ranked r CROSS JOIN rotation p JOIN ranked d ON d.slot=(
      CASE WHEN r.slot<p.pivot THEN r.slot+p.hi-p.pivot ELSE r.slot+p.lo-p.pivot END
    ) WHERE r.slot>=p.lo AND r.slot<p.hi
)
UPDATE ak_host_v1_operations AS o SET created=m.created FROM moved m
WHERE o.owner_id=m.owner_id AND o.session_id=m.session_id AND o.actor_id=m.actor_id
AND o.request_id=m.request_id AND o.state='queued'

-- queue.cancel
UPDATE ak_host_v1_operations SET state='cancelled',receipt=?,body=NULL,reserved=NULL WHERE owner_id=? AND session_id=? AND actor_id=? AND request_id=? AND state='queued'

-- op.find
SELECT * FROM ak_host_v1_operations WHERE owner_id=? AND session_id=? AND actor_id=? AND request_id=?
