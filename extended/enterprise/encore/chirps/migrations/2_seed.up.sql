INSERT INTO authors (id, username, created_at, updated_at)
SELECT
  g,
  'author' || g,
  TIMESTAMPTZ '2026-01-01 00:00:00Z',
  TIMESTAMPTZ '2026-01-01 00:00:00Z'
FROM generate_series(1, 10) AS g
ON CONFLICT (id) DO NOTHING;

INSERT INTO chirps (id, text, author_id, status, created_at, updated_at)
SELECT
  g,
  'Chirp ' || g,
  ((g - 1) % 10) + 1,
  'published',
  TIMESTAMPTZ '2026-01-01 00:00:00Z',
  TIMESTAMPTZ '2026-01-01 00:00:00Z'
FROM generate_series(1, 200) AS g
ON CONFLICT (id) DO NOTHING;

SELECT setval(pg_get_serial_sequence('authors', 'id'), (SELECT COALESCE(MAX(id), 1) FROM authors));
SELECT setval(pg_get_serial_sequence('chirps', 'id'), (SELECT COALESCE(MAX(id), 1) FROM chirps));
