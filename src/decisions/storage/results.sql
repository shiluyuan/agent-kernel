-- results.lookup
SELECT lease_key,status,execution_id,epoch FROM ak_host_v1_runs
WHERE owner_id=? AND session_id=? AND run_id=? LIMIT 2

-- results.file
SELECT resource_id AS "resourceId",version,name,media_type AS "mediaType",CAST(bytes AS DOUBLE PRECISION) AS bytes,
CASE WHEN ?=1 THEN body END AS body
FROM ak_host_v1_results
WHERE lease_key=? AND resource_id=? AND version=? AND (shareable=1 OR ?=0)

-- results.save
INSERT INTO ak_host_v1_results
(lease_key,resource_id,version,name,media_type,bytes,shareable,body)
VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(lease_key,resource_id,version) DO NOTHING
RETURNING resource_id

-- results.matches
SELECT 1 FROM ak_host_v1_results WHERE lease_key=? AND resource_id=? AND version=?
AND name=? AND media_type=? AND shareable=? AND body=?

-- results.begin
SAVEPOINT ak_result_storage

-- results.rollback
ROLLBACK TO SAVEPOINT ak_result_storage

-- results.release
RELEASE SAVEPOINT ak_result_storage

-- results.versions
SELECT lease_key,resource_id AS "resourceId",version,name,media_type AS "mediaType",CAST(bytes AS DOUBLE PRECISION) AS bytes
FROM ak_host_v1_results WHERE lease_key IN (?*) AND shareable=1
ORDER BY resource_id,version

-- results.runs
SELECT r.run_id,r.lease_key,r.status,
  CASE WHEN t.version IS NOT NULL AND t.message_id IS NOT NULL AND TRIM(t.answer)<>'' THEN 1 ELSE 0 END AS answered,
  CASE WHEN EXISTS(SELECT 1 FROM ak_host_v1_tools x WHERE x.lease_key=r.lease_key AND x.status IN ('unknown','pending')) THEN 1 ELSE 0 END AS unknown_tool,
  CASE WHEN EXISTS(SELECT 1 FROM ak_host_v1_tools x WHERE x.lease_key=r.lease_key AND x.status='succeeded' AND x.result=?) THEN 1 ELSE 0 END AS unavailable
FROM ak_host_v1_runs r LEFT JOIN ak_host_v1_turns t ON r.lease_key=t.lease_key
WHERE r.owner_id=? AND r.session_id=? AND r.run_id IN (?*)

-- results.tasks
SELECT deadline_at<=@clock AS late,lease_key,task_id,required,deadline_at,status,result_ref,input_id,answer_ref
FROM ak_host_v1_result_tasks WHERE lease_key IN (?*) ORDER BY task_id

-- task.read
SELECT *,deadline_at<=@clock AS late FROM ak_host_v1_result_tasks WHERE lease_key=? AND task_id=?

-- task.register
INSERT INTO ak_host_v1_result_tasks(lease_key,task_id,required,deadline_at,status)
VALUES(?,?,?,?,'pending')

-- task.complete
UPDATE ak_host_v1_result_tasks SET status=?,result_ref=? WHERE lease_key=? AND task_id=?

-- task.consume
UPDATE ak_host_v1_result_tasks SET input_id=?,input_seq=? WHERE lease_key=? AND task_id=?

-- task.confirm
UPDATE ak_host_v1_result_tasks SET answer_ref=? WHERE lease_key=? AND task_id=?

-- share.recipient
SELECT share_id,run_id,lease_key,files,expires_at,CASE WHEN ?=1 THEN snapshot END AS snapshot
FROM ak_host_v1_answer_shares
WHERE share_id=? AND owner_id=? AND session_id=? AND recipient_id=?
AND revoked_at IS NULL AND expires_at>@clock

-- share.resolve
SELECT owner_id AS "ownerId",session_id AS "sessionId",run_id AS "runId",creator_id AS "creatorId",
recipient_id AS "recipientId",files,CAST(expires_at AS DOUBLE PRECISION) AS "expiresAt"
FROM ak_host_v1_answer_shares WHERE share_id=? AND recipient_id=?
AND revoked_at IS NULL AND expires_at>@clock

-- share.existing
SELECT share_id,request_hash,snapshot,expires_at,revoked_at IS NULL AND expires_at>@clock AS live
FROM ak_host_v1_answer_shares WHERE request_key=?

-- share.create
INSERT INTO ak_host_v1_answer_shares
(share_id,owner_id,session_id,creator_id,recipient_id,lease_key,run_id,
 request_key,request_hash,files,snapshot,created_at,expires_at)
VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)

-- share.revoke
UPDATE ak_host_v1_answer_shares SET revoked_at=COALESCE(revoked_at,@clock)
WHERE share_id=? AND owner_id=? AND session_id=? AND creator_id=?
RETURNING revoked_at

-- revision.head
SELECT cursor_seq FROM ak_host_v1_sessions WHERE owner_id=? AND session_id=?

-- revision.lock
SELECT cursor_seq FROM ak_host_v1_sessions WHERE owner_id=? AND session_id=?@lock

-- revision.source
SELECT t.question,t.message_id,t.anchor,
  t.status='succeeded' AND t.version=? AND t.message_id IS NOT NULL AS valid,
  t.tool_count<>0 OR EXISTS(SELECT 1 FROM ak_host_v1_tools x WHERE x.lease_key=t.lease_key) AS used_tool,
  EXISTS(SELECT 1 FROM ak_host_v1_results y WHERE y.lease_key=t.lease_key) AS used_file,
  (SELECT o.receipt FROM ak_host_v1_operations o
   WHERE o.owner_id=t.owner_id AND o.session_id=t.session_id
     AND o.run_id=t.run_id AND o.kind='turn' LIMIT 1) AS receipt,
  (SELECT r.run_id FROM ak_host_v1_turns r
   WHERE r.owner_id=t.owner_id AND r.session_id=t.session_id AND r.question_id=t.question_id
   ORDER BY r.first_seq DESC LIMIT 1) AS latest
FROM ak_host_v1_turns t
WHERE t.owner_id=? AND t.session_id=? AND t.question_id=? AND t.author_id=? AND t.run_id=?

-- revision.page
SELECT @public FROM ak_host_v1_turns t
WHERE owner_id=? AND session_id=? AND question_id=? AND author_id=?
AND first_seq<? AND last_seq>=first_seq ORDER BY first_seq DESC LIMIT ?

-- revision.used
SELECT 1 FROM ak_host_v1_operations WHERE owner_id=? AND session_id=?
AND kind='turn' AND state='queued' AND expires>@clock
UNION ALL SELECT 1 FROM ak_host_v1_runs WHERE owner_id=? AND session_id=? AND run_id<>? LIMIT 1

-- revision.record
INSERT INTO ak_host_v1_revisions(owner_id,session_id,run_id,source_session,source_run,source_version,kind)
VALUES(?,?,?,?,?,?,?)
