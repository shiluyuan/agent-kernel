-- session.cursor
SELECT cursor_seq FROM ak_host_v1_sessions WHERE owner_id=? AND session_id=?

-- memory.create
INSERT INTO ak_host_v1_memories(owner_id,actor_id,revision,items) VALUES(?,?,0,'[]') ON CONFLICT DO NOTHING

-- memory.link
INSERT INTO ak_host_v1_context_runs(lease_key,actor_id,revision,expires_at) VALUES(?,?,?,?)

-- memory.update
UPDATE ak_host_v1_memories SET revision=revision+1,items=? WHERE owner_id=? AND actor_id=? AND revision=? RETURNING revision

-- memory.read
SELECT revision,items FROM ak_host_v1_memories WHERE owner_id=? AND actor_id=?

-- memory.lock
SELECT revision,items FROM ak_host_v1_memories WHERE owner_id=? AND actor_id=?@lock

-- memory.revision
SELECT revision FROM ak_host_v1_memories WHERE owner_id=? AND actor_id=?

-- memory.fence
SELECT revision FROM ak_host_v1_memories WHERE owner_id=? AND actor_id=?@lock

-- memory.selection
FROM ak_host_v1_turns t
    LEFT JOIN ak_host_v1_context_runs c ON t.lease_key=c.lease_key
    WHERE t.owner_id=? AND t.session_id=? AND t.author_id=?
      AND t.status='succeeded' AND t.version IS NOT NULL AND t.last_seq<?
      AND t.question<>'' AND t.answer<>''
      AND (c.lease_key IS NULL OR (c.actor_id=? AND c.revision=?
        AND (c.expires_at IS NULL OR c.expires_at>?)))
      AND NOT EXISTS (SELECT 1 FROM ak_host_v1_turns n WHERE n.owner_id=t.owner_id
        AND n.session_id=t.session_id AND n.anchor=t.anchor AND n.first_seq>t.first_seq)
      AND NOT EXISTS (SELECT 1 FROM ak_host_v1_revisions v
        JOIN ak_host_v1_turns n ON n.owner_id=v.owner_id AND n.session_id=v.session_id
          AND n.run_id=v.run_id
        WHERE v.owner_id=t.owner_id AND v.session_id=t.session_id AND v.kind='regenerate'
          AND n.author_id=t.author_id AND n.anchor<t.anchor AND n.first_seq>t.first_seq)

-- memory.recent
SELECT t.run_id,t.anchor,substr(t.question,1,65537) AS question,
    substr(t.answer,1,65537) AS answer,c.revision,c.expires_at
@selection ORDER BY t.anchor DESC LIMIT ?

-- memory.context
WITH visible AS (
  SELECT t.lease_key,t.anchor,c.revision,c.expires_at,
         ROW_NUMBER() OVER (ORDER BY t.anchor DESC) AS place, COUNT(*) OVER () AS total
  @selection
)
SELECT t.run_id,substr(t.question,1,65537) AS question,substr(t.answer,1,65537) AS answer,
       v.revision,v.expires_at,v.total
FROM visible v JOIN ak_host_v1_turns t ON t.lease_key=v.lease_key
WHERE v.place<=? OR v.place=v.total ORDER BY v.anchor DESC
