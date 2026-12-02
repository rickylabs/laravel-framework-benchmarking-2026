CREATE TABLE "authors" (
    "id" SERIAL NOT NULL,
    "username" VARCHAR(255) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "authors_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "chirps" (
    "id" SERIAL NOT NULL,
    "text" VARCHAR(255) NOT NULL,
    "author_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chirps_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "chirps_author_id_index" ON "chirps"("author_id");

ALTER TABLE "chirps" ADD CONSTRAINT "chirps_author_id_foreign" FOREIGN KEY ("author_id") REFERENCES "authors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
