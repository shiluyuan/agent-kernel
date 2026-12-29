-- event.append
INSERT INTO ak_host_v1_events(owner_id,session_id,seq,payload)
VALUES(?,?,?,?)

-- tools.uncertain
UPDATE ak_host_v1_tools SET status='unknown'
WHERE lease_key=? AND status='pending'

-- run.close
UPDATE ak_host_v1_runs SET status=? WHERE lease_key=?

-- session.close
UPDATE ak_host_v1_sessions SET active_lease=NULL, lease_ms=NULL, cursor_seq=?,
touched=@clock, native_id=? WHERE owner_id=? AND session_id=?

-- session.lock
SELECT * FROM ak_host_v1_sessions WHERE owner_id=? AND session_id=?@lock

-- run.status
SELECT status FROM ak_host_v1_runs
WHERE lease_key=? AND run_id=?

-- session.create
INSERT INTO ak_host_v1_sessions(owner_id,session_id,title,touched)
VALUES(?,?,?,@clock) ON CONFLICT(owner_id,session_id) DO NOTHING

-- run.prior
SELECT input_hash,status,execution_id AS "executionId",run_id AS "runId",epoch
FROM ak_host_v1_runs WHERE owner_id=? AND session_id=? AND request_id=?

-- run.create
INSERT INTO ak_host_v1_runs(lease_key,owner_id,session_id,run_id,
execution_id,epoch,request_id,input_hash,status)
VALUES(?,?,?,?,?,?,?,?,'running') ON CONFLICT(lease_key) DO NOTHING RETURNING lease_key

-- session.start
UPDATE ak_host_v1_sessions SET active_lease=?, lease_ms=?, cursor_seq=?,
touched=@clock WHERE owner_id=? AND session_id=?

-- run.cursor
SELECT through_seq FROM ak_host_v1_runs WHERE lease_key=?

-- event.digest
SELECT digest FROM ak_host_v1_sources
WHERE lease_key=? AND source_seq=?

-- event.record
INSERT INTO ak_host_v1_sources(lease_key,source_seq,digest) VALUES(?,?,?)

-- run.advance
UPDATE ak_host_v1_runs SET through_seq=? WHERE lease_key=?

-- session.advance
UPDATE ak_host_v1_sessions SET cursor_seq=?, touched=@clock WHERE owner_id=? AND session_id=?

-- session.heartbeat
UPDATE ak_host_v1_sessions SET touched=@clock WHERE owner_id=? AND session_id=?

-- clock.ms
SELECT @clock AS ms

-- session.read
SELECT * FROM ak_host_v1_sessions WHERE owner_id=? AND session_id=?

-- event.history
SELECT seq,payload FROM ak_host_v1_events WHERE owner_id=? AND session_id=? AND seq>? ORDER BY seq LIMIT ?

-- session.list
SELECT s.session_id AS "sessionId",title,cursor_seq,active_lease
FROM ak_host_v1_sessions s LEFT JOIN ak_host_v1_activity a
ON s.owner_id=a.owner_id AND s.session_id=a.session_id
WHERE s.owner_id=? ORDER BY COALESCE(a.activity_at,s.touched) DESC,s.session_id

-- tool.read
SELECT * FROM ak_host_v1_tools WHERE lease_key=? AND operation_id=?

-- tool.settle
UPDATE ak_host_v1_tools SET status=?, result=?
WHERE lease_key=? AND operation_id=?

-- tool.claim
INSERT INTO ak_host_v1_tools(lease_key,operation_id,request_hash,status)
VALUES(?,?,?,'pending')

-- tool.receipt
SELECT t.status,t.result FROM ak_host_v1_tools t
JOIN ak_host_v1_runs r ON r.lease_key=t.lease_key
WHERE t.lease_key=? AND r.run_id=? AND t.operation_id=?

-- resume.delete
DELETE FROM ak_host_v1_native_resume WHERE owner_id=? AND session_id=?

-- resume.read
SELECT * FROM ak_host_v1_native_resume WHERE owner_id=? AND session_id=?

-- resume.reserve
INSERT INTO ak_host_v1_native_resume
(owner_id,session_id,binding_hash,native_id,lease_key,through_seq)
VALUES(?,?,?,?,?,?)
ON CONFLICT(owner_id,session_id) DO UPDATE SET
binding_hash=excluded.binding_hash, native_id=excluded.native_id,
lease_key=excluded.lease_key, through_seq=excluded.through_seq

-- resume.detach
UPDATE ak_host_v1_sessions SET native_id=NULL WHERE owner_id=? AND session_id=?

-- tools.unknown
SELECT 1 FROM ak_host_v1_tools WHERE lease_key=? AND status='unknown' LIMIT 1

-- resume.settle
UPDATE ak_host_v1_native_resume SET native_id=?, through_seq=?, lease_key=NULL WHERE owner_id=? AND session_id=?

-- session.before
SELECT * FROM ak_host_v1_sessions
WHERE active_lease IS NOT NULL AND touched < ?
ORDER BY owner_id,session_id@lock

-- session.expired
SELECT * FROM ak_host_v1_sessions
WHERE active_lease IS NOT NULL AND @deadline < ? AND (lease_ms IS NOT NULL OR touched < ?)
ORDER BY owner_id,session_id@lock
