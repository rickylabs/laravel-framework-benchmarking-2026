INSERT INTO authors (id, username)
SELECT g, 'author' || g
FROM generate_series(1, 10) AS g
ON CONFLICT (id) DO NOTHING;

INSERT INTO chirps (id, text, author_id, attributes, counter, created_at)
SELECT
  i,
  'Chirp ' || i,
  1 + ((i - 1) % 10),
  jsonb_build_object(
    'category', (ARRAY['tech', 'news', 'ops', 'bench'])[1 + ((i - 1) % 4)],
    'priority', 1 + ((i - 1) % 5),
    'verified', (i % 2) = 0,
    'region', CASE WHEN i % 3 = 0 THEN 'eu' ELSE 'us' END
  ),
  0,
  TIMESTAMPTZ '2026-01-01T00:00:00.000Z'
FROM generate_series(1, 1000) AS i
ON CONFLICT (id) DO NOTHING;

SELECT setval(
  pg_get_serial_sequence('authors', 'id'),
  GREATEST((SELECT COALESCE(MAX(id), 1) FROM authors), 10)
);

SELECT setval(
  pg_get_serial_sequence('chirps', 'id'),
  GREATEST((SELECT COALESCE(MAX(id), 1) FROM chirps), 1000)
);
