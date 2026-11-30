-- #C1433 (board-media-attachments, the owner's B in the board thread): the file store also takes iPhone pictures (HEIC), video
-- (MP4, MOV) and audio (M4A, MP3, WAV), up to 90 MB each (raw bytes, under the Worker's 100 MB request limit). The files table's
-- CHECKs named the old types and 15 MB, so it is rebuilt with the new ones; every row is kept as it was. file_links points at
-- files(id), so the foreign keys are checked at the end of the migration instead of at the DROP.
PRAGMA defer_foreign_keys = on;

CREATE TABLE files_new (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 16 AND 64),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  type TEXT NOT NULL CHECK (type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/heic', 'application/pdf', 'text/plain', 'text/markdown', 'text/csv', 'application/json', 'video/mp4', 'video/quicktime', 'audio/mp4', 'audio/mpeg', 'audio/wav')),
  size INTEGER NOT NULL CHECK (size > 0 AND size <= 90 * 1024 * 1024),
  sha256 TEXT NOT NULL,
  added_by TEXT NOT NULL,
  added_at INTEGER NOT NULL
);
INSERT INTO files_new (id, name, type, size, sha256, added_by, added_at) SELECT id, name, type, size, sha256, added_by, added_at FROM files;
DROP TABLE files;
ALTER TABLE files_new RENAME TO files;

-- What the Mac made of a voice note, a video or a HEIC picture, so agents can understand it (scripts/media-text.mjs): its
-- transcript (the text in the row), its still frames (each a stored JPEG), or why nothing could be made ("failed", so it is not
-- tried again). A file with any row here is done.
CREATE TABLE file_derived (
  source_id TEXT NOT NULL REFERENCES files (id),
  kind TEXT NOT NULL CHECK (kind IN ('transcript', 'frame', 'failed')),
  pos INTEGER NOT NULL CHECK (pos BETWEEN 0 AND 5),
  file_id TEXT REFERENCES files (id),
  text TEXT CHECK (text IS NULL OR length(text) <= 60000),
  at INTEGER NOT NULL,
  CHECK ((kind = 'frame') = (file_id IS NOT NULL)),
  CHECK ((kind = 'frame') = (text IS NULL)),
  PRIMARY KEY (source_id, kind, pos)
);

PRAGMA defer_foreign_keys = off;
