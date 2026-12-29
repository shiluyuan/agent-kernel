-- activity.tick
INSERT INTO ak_host_v1_clock(owner_id,revision) VALUES(?,1)
ON CONFLICT(owner_id) DO UPDATE SET revision=ak_host_v1_clock.revision+1
RETURNING revision

-- offer.retire
INSERT INTO ak_host_v1_retired(lease_key,seq) VALUES(?,?) ON CONFLICT DO NOTHING

-- turn.upsert
INSERT INTO ak_host_v1_turns
(owner_id,session_id,lease_key,run_id,question_id,author_id,created_at,anchor,
first_seq,last_seq,question,answer,message_id,version,status,calls,tool_count)
VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
ON CONFLICT(lease_key) DO UPDATE SET last_seq=excluded.last_seq,question=excluded.question,
answer=excluded.answer,message_id=excluded.message_id,version=excluded.version,
status=excluded.status,calls=excluded.calls,tool_count=excluded.tool_count

-- activity.advance
UPDATE ak_host_v1_activity SET through_seq=? WHERE owner_id=? AND session_id=?

-- activity.upsert
INSERT INTO ak_host_v1_activity
(owner_id,session_id,activity_at,through_seq,attention,pending,changed,page_key) VALUES(?,?,?,?,?,?,?,?)
ON CONFLICT(owner_id,session_id) DO UPDATE SET activity_at=excluded.activity_at,
through_seq=excluded.through_seq,attention=excluded.attention,pending=excluded.pending,
changed=excluded.changed

-- activity.read
SELECT * FROM ak_host_v1_activity WHERE owner_id=? AND session_id=?

-- turn.delta
UPDATE ak_host_v1_turns
SET last_seq=?,answer=CASE WHEN message_id=? AND version IS NULL THEN answer || ? ELSE ? END,
message_id=?,version=NULL WHERE lease_key=? RETURNING lease_key

-- turn.origin
INSERT INTO ak_host_v1_origins(lease_key,question_id,author_id,created_at,first_seq)
VALUES(?,?,?,?,?)

-- turn.original
SELECT anchor,author_id,created_at,question FROM ak_host_v1_turns WHERE owner_id=? AND session_id=? AND question_id=? ORDER BY first_seq LIMIT 1

-- turn.read
SELECT * FROM ak_host_v1_turns WHERE lease_key=?

-- offer.clear
DELETE FROM ak_host_v1_retired WHERE lease_key=?

-- turn.runs
SELECT r.lease_key,r.run_id,r.status,o.question_id,o.author_id,o.created_at,o.first_seq
FROM ak_host_v1_runs r LEFT JOIN ak_host_v1_origins o ON r.lease_key=o.lease_key
WHERE r.owner_id=? AND r.session_id=?

-- turn.clearDetails
DELETE FROM ak_host_v1_details WHERE lease_key IN (SELECT lease_key FROM ak_host_v1_runs WHERE owner_id=? AND session_id=?)

-- turn.clear
DELETE FROM ak_host_v1_turns WHERE owner_id=? AND session_id=?

-- offer.retired
SELECT seq FROM ak_host_v1_retired WHERE lease_key=?

-- directory.columns
SELECT s.session_id AS "sessionId", COALESCE(v.title,s.title) AS title,s.active_lease,a.page_key,
  CAST(s.cursor_seq AS DOUBLE PRECISION) AS "cursor",v.group_id AS "groupId",v.starred,v.archived,
  a.attention>COALESCE(v.read_seq,0) AS unread,CAST(COALESCE(v.read_seq,0) AS DOUBLE PRECISION) AS "readThrough",
  a.pending<>'[]' AS pending, CAST(a.activity_at AS DOUBLE PRECISION) AS "lastActivityAt",
  CAST(COALESCE(v.revision,0) AS DOUBLE PRECISION) AS revision

-- directory.join
FROM ak_host_v1_activity a JOIN ak_host_v1_sessions s
ON a.owner_id=s.owner_id AND a.session_id=s.session_id
LEFT JOIN ak_host_v1_views v ON a.owner_id=v.owner_id AND a.session_id=v.session_id
AND v.actor_id=? WHERE a.owner_id=?

-- directory.one
@columns @join AND a.session_id=?

-- groups.list
SELECT group_id AS "groupId",name,CAST(position AS DOUBLE PRECISION) AS position,
       CAST(revision AS DOUBLE PRECISION) AS revision
FROM ak_host_v1_groups WHERE owner_id=? AND actor_id=? AND name IS NOT NULL ORDER BY position,group_id

-- directory.mark
INSERT INTO ak_host_v1_views(owner_id,actor_id,session_id,read_seq,changed)
VALUES(?,?,?,?,?) ON CONFLICT(owner_id,actor_id,session_id)
DO UPDATE SET read_seq=excluded.read_seq,changed=excluded.changed

-- groups.exists
SELECT 1 FROM ak_host_v1_groups WHERE owner_id=? AND actor_id=? AND group_id=? AND name IS NOT NULL

-- directory.create
INSERT INTO ak_host_v1_views(owner_id,actor_id,session_id,changed)
VALUES(?,?,?,?) ON CONFLICT(owner_id,actor_id,session_id) DO NOTHING

-- groups.read
SELECT * FROM ak_host_v1_groups WHERE owner_id=? AND actor_id=? AND group_id=?

-- groups.upsert
INSERT INTO ak_host_v1_groups(owner_id,actor_id,group_id,name,position,revision,changed)
VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner_id,actor_id,group_id) DO UPDATE SET
name=excluded.name,position=excluded.position,revision=excluded.revision,changed=excluded.changed

-- groups.detach
UPDATE ak_host_v1_views SET group_id=NULL,revision=revision+1,changed=? WHERE owner_id=? AND actor_id=? AND group_id=?

-- answer.read
SELECT t.question_id,e.payload FROM ak_host_v1_turns t
JOIN ak_host_v1_events e ON e.owner_id=t.owner_id AND e.session_id=t.session_id
WHERE t.owner_id=? AND t.session_id=? AND t.run_id=? AND t.message_id=?
AND t.version=? AND e.seq=? AND e.seq BETWEEN t.first_seq AND t.last_seq AND t.status='succeeded'

-- activity.cursor
SELECT through_seq,pending FROM ak_host_v1_activity WHERE owner_id=? AND session_id=?

-- details.turn
SELECT lease_key,first_seq,last_seq FROM ak_host_v1_turns WHERE owner_id=? AND session_id=? AND run_id=?

-- details.read
SELECT e.seq,e.payload FROM ak_host_v1_details d JOIN ak_host_v1_events e
ON e.owner_id=? AND e.session_id=? AND e.seq=d.seq
WHERE d.lease_key=? AND d.seq>? AND d.seq<=? ORDER BY d.seq LIMIT ?

-- activity.through
SELECT through_seq FROM ak_host_v1_activity WHERE owner_id=? AND session_id=?

-- turn.details
INSERT INTO ak_host_v1_details(lease_key,seq) VALUES (?,?)

-- turn.public
t.question_id AS "questionId",t.run_id AS "runId",t.author_id AS "authorId",t.question@answer,
t.status,t.message_id AS "messageId",t.version,CAST(t.tool_count AS DOUBLE PRECISION) AS "toolCount",
CAST(t.created_at AS DOUBLE PRECISION) AS "createdAt",
CAST(t.first_seq AS DOUBLE PRECISION) AS "firstSequence",
CAST(t.last_seq AS DOUBLE PRECISION) AS "lastSequence"

-- turn.window
SELECT t.lease_key,t.question_id,t.anchor
FROM ak_host_v1_turns t WHERE t.owner_id=? AND t.session_id=? AND t.last_seq>=t.first_seq
AND NOT EXISTS (SELECT 1 FROM ak_host_v1_turns n WHERE n.owner_id=t.owner_id AND n.session_id=t.session_id
  AND n.anchor=t.anchor AND n.first_seq>t.first_seq AND n.last_seq>=n.first_seq)
