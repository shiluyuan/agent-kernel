-- audit.active
SELECT r.token FROM ak_host_v1_receipt_queries r
JOIN ak_host_v1_tools t ON t.lease_key=r.lease_key AND t.operation_id=r.operation_id
WHERE r.lease_key=? AND r.operation_id=? AND r.token=? AND r.expires>@clock
AND t.status='unknown' AND t.request_hash=?

-- tool.verify
SELECT 1 FROM ak_host_v1_tools
WHERE lease_key=? AND operation_id=? AND status='pending' AND request_hash=?

-- effect.reserve
INSERT INTO ak_host_v1_effects(effect,lease_key,operation_id)
VALUES(?,?,?) ON CONFLICT DO NOTHING RETURNING effect

-- audit.issues
SELECT t.operation_id AS "operationId",t.request_hash AS "requestHash" FROM ak_host_v1_tools t
LEFT JOIN ak_host_v1_receipt_queries r ON r.lease_key=t.lease_key AND r.operation_id=t.operation_id
WHERE t.lease_key=? AND t.status='unknown' AND (r.expires IS NULL OR r.expires<=@clock)
ORDER BY COALESCE(r.expires,0),t.operation_id LIMIT 8

-- audit.count
SELECT COUNT(*) AS count FROM ak_host_v1_tools
WHERE lease_key=? AND status='unknown'

-- audit.reserve
INSERT INTO ak_host_v1_receipt_queries(lease_key,operation_id,token,expires)
SELECT lease_key,operation_id,?,@clock+? FROM ak_host_v1_tools
WHERE lease_key=? AND operation_id=? AND status='unknown' AND request_hash=?
ON CONFLICT(lease_key,operation_id) DO UPDATE
SET token=excluded.token,expires=excluded.expires
WHERE ak_host_v1_receipt_queries.expires<=@clock RETURNING token

-- audit.defer
UPDATE ak_host_v1_receipt_queries SET expires=@clock+?,token=''
WHERE lease_key=? AND operation_id=? AND token=?

-- audit.remove
DELETE FROM ak_host_v1_receipt_queries WHERE lease_key=? AND operation_id=? AND token=?

-- metrics.write
INSERT INTO ak_host_v1_metrics(lease_key,snapshot)
SELECT lease_key,? FROM ak_host_v1_runs WHERE lease_key=? AND through_seq=?
ON CONFLICT(lease_key) DO UPDATE SET snapshot=excluded.snapshot
RETURNING lease_key

-- metrics.read
SELECT snapshot FROM ak_host_v1_metrics WHERE lease_key=?

-- draft.turn
SELECT question_id AS "questionId",message_id AS "messageId",version
FROM ak_host_v1_turns WHERE lease_key=? AND message_id<>'' AND version<>''

-- draft.existing
SELECT * FROM ak_host_v1_skill_drafts WHERE owner_id=? AND session_id=? AND draft_id=?

-- draft.create
INSERT INTO ak_host_v1_skill_drafts(owner_id,session_id,draft_id,author_id,state,revision,content)
VALUES(?,?,?,?,'pending',?,?) ON CONFLICT DO NOTHING

-- draft.lock
SELECT * FROM ak_host_v1_skill_drafts WHERE owner_id=? AND session_id=? AND draft_id=?@lock

-- draft.review
UPDATE ak_host_v1_skill_drafts SET state=?,reviewer_id=?
WHERE owner_id=? AND session_id=? AND draft_id=? AND state='pending'
RETURNING *
