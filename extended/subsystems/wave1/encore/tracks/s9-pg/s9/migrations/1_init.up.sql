CREATE TABLE IF NOT EXISTS authors (
  id BIGSERIAL PRIMARY KEY,
  username VARCHAR(255) NOT NULL
);

CREATE TABLE IF NOT EXISTS chirps (
  id BIGSERIAL PRIMARY KEY,
  text VARCHAR(255) NOT NULL,
  author_id BIGINT NOT NULL REFERENCES authors(id),
  attributes JSONB NOT NULL,
  counter INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS chirps_author_id_idx ON chirps (author_id);
CREATE INDEX IF NOT EXISTS chirps_attributes_gin_idx ON chirps USING GIN (attributes);
