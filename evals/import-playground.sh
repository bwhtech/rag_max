#!/usr/bin/env bash
# Copies a set of documents from a rag-playground database into a RAG Max knowledge base, as they are: the pages as
# they were read, the passages with their embeddings and their ids, and the files. Nothing is read or embedded again,
# so it costs nothing, and search finds exactly what it found in the playground.
#
# Usage: evals/import-playground.sh <knowledge base> <file with one document name a line>
# Settings (environment):
#   PLAYGROUND_DATABASE_URL  the playground's database (source)
#   PLAYGROUND_DATA_DIR      the playground's data folder (pdfs/, pages/)
#   RAG_DATABASE_URL         the RAG Max database (target). Use one of its own for evals, not a live server's.
#   RAG_DATA_DIR             the RAG Max data folder of that database
# Run it once for a new target database. The passage ids are kept, so the target must not hold other passages
# with the same ids: one playground database for each target database.
set -euo pipefail
KB=${1:?knowledge base id}
NAMES=${2:?file with document names}
: "${PLAYGROUND_DATABASE_URL:?}" "${PLAYGROUND_DATA_DIR:?}" "${RAG_DATABASE_URL:?}" "${RAG_DATA_DIR:?}"
cd "$(dirname "$0")/.."

# The index the measured profile uses: structure chunks of 350 tokens, text layer plus vision pages, chunker 5.
VARIANT_HASH=f5e6a8b1897d1ee6
CHUNKER=$(bun -e 'import { CHUNKER_VERSION } from "./packages/core/src/indexing/chunking"; console.log(CHUNKER_VERSION)')
src() { psql "$PLAYGROUND_DATABASE_URL" -v ON_ERROR_STOP=1 -qAt "$@"; }
dst() { psql "$RAG_DATABASE_URL" -v ON_ERROR_STOP=1 -qAt "$@"; }

echo "Making the tables of the target database"
bun -e 'import { migrate } from "./packages/core/src/db"; await migrate(); process.exit(0)'

dst -c "drop table if exists import_names, import_documents, import_pages, import_passages"
dst -c "create unlogged table import_names (name text primary key);
        create unlogged table import_documents (id uuid primary key, name text, sha256 text, pages int, bytes bigint, created_at timestamptz);
        create unlogged table import_pages (like pages);
        create unlogged table import_passages (id bigint, source_id uuid, page int, ordinal int, reading text, section text, parent_key text, text text, search_text text, tokens int, embedding vector(1024))"
sort -u "$NAMES" | dst -c "\copy import_names from stdin with (format csv, quote E'\b', delimiter E'\t')"

echo "Copying documents and pages"
src -c "\copy (select id, name, sha256, pages, bytes, created_at from documents where status = 'ready') to stdout" | dst -c "\copy import_documents from stdin"
src -c "\copy (select doc_id, page, text_layer, text_markdown, vision_markdown, card, disagreement, width, height, image_share, vision_reason from pages) to stdout" \
  | dst -c "\copy import_pages (source_id, page, text_layer, text_markdown, vision_markdown, card, disagreement, width, height, image_share, vision_reason) from stdin"
echo "Copying passages with their embeddings"
src -c "\copy (select c.id, c.doc_id, c.page, c.ordinal, c.source, c.section, c.parent_key, c.text, c.search_text, c.tokens, c.embedding from chunks c join variants v on v.id = c.variant_id where v.kind = 'classic' and v.config_hash = '$VARIANT_HASH' and v.status = 'ready') to stdout" \
  | dst -c "\copy import_passages from stdin"

echo "Filling knowledge base $KB"
dst <<SQL
begin;
insert into knowledge_bases (id) values ('$KB') on conflict do nothing;
insert into sources (id, knowledge_base, name, sha256, pages, bytes, status, progress, index_version, created_at, ready_at)
  select d.id, '$KB', d.name, d.sha256, d.pages, d.bytes, 'ready', 1, $CHUNKER, d.created_at, now()
  from import_documents d join import_names n on n.name = d.name;
insert into pages select p.* from import_pages p join sources s on s.id = p.source_id where s.knowledge_base = '$KB';
-- In id order: neighbouring passages keep neighbouring ids, which packing reads (retrieval/pack.ts).
insert into passages (id, source_id, page, ordinal, reading, section, parent_key, text, search_text, tokens, embedding)
  select p.* from import_passages p join sources s on s.id = p.source_id where s.knowledge_base = '$KB' order by p.id;
select setval('passages_id_seq', (select max(id) from passages));
commit;
drop table import_names, import_documents, import_pages, import_passages;
analyze sources; analyze pages; analyze passages;
SQL

# The files stay where they are: the page images and the PDFs are read through links.
mkdir -p "$RAG_DATA_DIR"
[ -e "$RAG_DATA_DIR/pages" ] || ln -s "$PLAYGROUND_DATA_DIR/pages" "$RAG_DATA_DIR/pages"
[ -e "$RAG_DATA_DIR/sources" ] || ln -s "$PLAYGROUND_DATA_DIR/pdfs" "$RAG_DATA_DIR/sources"

dst -c "select 'sources: ' || count(*) from sources where knowledge_base = '$KB'
        union all select 'pages: ' || count(*) from pages p join sources s on s.id = p.source_id where s.knowledge_base = '$KB'
        union all select 'passages: ' || count(*) from passages p join sources s on s.id = p.source_id where s.knowledge_base = '$KB'"
echo "Names in the list: $(sort -u "$NAMES" | wc -l)"
