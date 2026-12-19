-- The article catalog of the owner's own sites for newsletter teasers (newsletter/teaser-catalog.ts).
CREATE TABLE IF NOT EXISTS "teaser_articles" (
    "id" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "words" TEXT NOT NULL,
    "lastmod" TIMESTAMP(3),
    "uses" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "teaser_articles_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "teaser_articles_url_key" ON "teaser_articles"("url");
CREATE INDEX IF NOT EXISTS "teaser_articles_host_idx" ON "teaser_articles"("host");
-- An angle's words are searched in the words of the address.
CREATE INDEX IF NOT EXISTS "teaser_articles_words_fts" ON "teaser_articles" USING GIN (to_tsvector('english', "words"));
