package com.cipherchat.ai;

import java.util.ArrayList;
import java.util.Collection;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;

/**
 * The semantic index of room messages: a background indexer that keeps an embedding for every text message,
 * and the search that combines it with Postgres full-text search.
 *
 * <p><b>It is a read model.</b> This class reads the {@code messages} table with SQL and never writes it;
 * the only tables it owns are {@code embedding_texts} and {@code message_embeddings}. Direct messages are
 * end-to-end encrypted and are not in {@code messages} at all, so they cannot end up here.
 *
 * <p><b>One vector per distinct text.</b> Chat repeats itself: "ok", "thanks", a pasted line. A vector per
 * message would embed the same text again and again, and — the reason this matters for correctness — an
 * approximate index full of identical vectors stops finding anything else: its graph links duplicates to
 * each other and the one message that answers a question becomes unreachable. So {@code embedding_texts}
 * holds one vector per text (keyed by its hash) and {@code message_embeddings} says which text each message
 * has.
 *
 * <p><b>Exact where it can be, approximate where it must be.</b> A search is confined to the rooms the
 * caller can read. When those hold a bounded number of messages the ranking is exact: every candidate's
 * distance is computed, so recall is complete and the room filter costs nothing. Only beyond that bound is
 * the approximate index used, over distinct texts, with the room filter applied to what it returns.
 *
 * <p><b>Indexing is a sweep, not an event handler.</b> Embedding inside the send path, or in an event
 * listener, would tie message delivery to the health of an optional model server: an embedder outage
 * would fill the outbox with failing publications. Instead a timer looks for messages that have no
 * embedding and embeds them in batches. Two passes share one query shape:
 * <ul>
 *   <li>the <em>tail</em> — the newest few thousand ids, newest first — so a new message is searchable by
 *       meaning a few seconds after it is sent, even while old history is still being backfilled;</li>
 *   <li>a <em>rolling scrub</em> that walks the whole id range a window at a time, forever, re-embedding
 *       anything missing, edited since it was embedded (the stored hash no longer matches the text), or
 *       embedded by a different model. Backfill of old history, edits, a model change and recovery from
 *       an outage are therefore the same code path, and nothing needs to be remembered about failures.
 *       Each lap ends by deleting vectors no message uses any more, so the vector of a deleted or edited
 *       message does not outlive it for long.</li>
 * </ul>
 * Every replica runs the timer; a Postgres advisory lock lets one of them work per tick.
 *
 * <p><b>Nearest is not the same as related.</b> A vector search always has a nearest neighbour, however
 * unrelated. A similarity floor keeps those out, so a question about something never discussed retrieves
 * nothing — and the answer can honestly be "not found" instead of a guess built on irrelevant messages.
 *
 * <p><b>Search never trusts the index for access control.</b> The room filter is part of the SQL, and the
 * ids that come back are turned into messages by the chatroom module, which checks readability again.
 */
@Component
public class SemanticIndex {

    private static final Logger log = LoggerFactory.getLogger(SemanticIndex.class);

    /** The column is {@code vector(384)}; a model with another dimension cannot be stored. */
    static final int DIMENSIONS = 384;
    /** Stable key for the indexer's leader lock ("aiindex" as bytes). */
    static final long LEADER_LOCK = 0x6169696E646578L;
    /** How far below the newest message the tail pass looks; far more than can be in flight at once. */
    private static final long TAIL_SLACK = 5_000;
    /** How long one tick keeps working while there is work: bounds the transaction that holds the leader lock. */
    private static final long TICK_BUDGET_NANOS = 3_000_000_000L;
    /** Text beyond this is not embedded: small embedding models read a few hundred tokens. */
    private static final int MAX_EMBED_CHARS = 1_200;
    /** Reciprocal-rank-fusion constant: the conventional 60 flattens the difference between adjacent ranks. */
    private static final int RRF_K = 60;
    /** Candidates taken from each leg before fusion. */
    private static final int CANDIDATES = 40;
    /** Distinct texts taken from the approximate index before the room filter is applied to their messages. */
    private static final int NEAREST_TEXTS = 200;

    /** Every embedded message of the caller's rooms, with its distance to the query: complete recall. */
    private static final String EXACT_LEG = """
            select e.message_id, t.embedding <=> cast(:q as vector) as distance
            from message_embeddings e
            join embedding_texts t on t.content_hash = e.content_hash
            where e.chatroom_id in (:rooms) and t.model = :model and (t.embedding <=> cast(:q as vector)) <= :far
            """;

    /** The nearest distinct texts according to the approximate index, then their messages in the caller's rooms. */
    private static final String APPROXIMATE_LEG = """
            select e.message_id, near.distance
            from (
                select t.content_hash, t.embedding <=> cast(:q as vector) as distance
                from embedding_texts t
                where t.model = :model
                order by t.embedding <=> cast(:q as vector)
                limit :texts
            ) near
            join message_embeddings e on e.content_hash = near.content_hash
            where e.chatroom_id in (:rooms) and near.distance <= :far
            """;

    public enum Mode {
        hybrid, keyword, semantic
    }

    /** {@code score} is only comparable within one result list. */
    public record Hit(long messageId, double score, boolean keyword, boolean semantic) {
    }

    public record Stats(long messages, long pending) {
    }

    private record Row(long id, String body, String hash) {
    }

    private final JdbcClient jdbc;
    private final TransactionTemplate tx;
    private final EmbeddingClient embeddings;
    private final boolean enabled;
    private final int batchSize;
    private final long scrubWindow;
    private final int exactScanLimit;
    private final Counter embedded;
    private final Counter modelCalls;
    private final AtomicLong pendingGauge = new AtomicLong();
    /** Ids that could not be embedded even alone and truncated; skipped until restart so one bad row cannot stall a batch forever. */
    private final Set<Long> unembeddable = ConcurrentHashMap.newKeySet();

    private volatile Boolean tablePresent;
    private volatile boolean dimensionMismatch;
    private volatile boolean iterativeScan = true;
    private volatile Stats cachedStats = new Stats(0, 0);
    private volatile long statsAt;

    public SemanticIndex(JdbcClient jdbc, PlatformTransactionManager txManager, EmbeddingClient embeddings, MeterRegistry meters,
                         @Value("${cipherchat.ai.index.enabled:true}") boolean enabled,
                         @Value("${cipherchat.ai.index.batch-size:32}") int batchSize,
                         @Value("${cipherchat.ai.index.scrub-window:5000}") long scrubWindow,
                         @Value("${cipherchat.ai.index.exact-scan-limit:50000}") int exactScanLimit) {
        this.jdbc = jdbc;
        this.tx = new TransactionTemplate(txManager);
        this.embeddings = embeddings;
        this.enabled = enabled;
        this.batchSize = Math.min(Math.max(batchSize, 1), 128);
        this.scrubWindow = Math.max(scrubWindow, 100);
        this.exactScanLimit = Math.max(exactScanLimit, 0);
        this.embedded = Counter.builder("cipherchat.ai.index.embedded").description("Messages added to the semantic index").register(meters);
        this.modelCalls = Counter.builder("cipherchat.ai.index.texts").description("Distinct texts sent to the embedding model").register(meters);
        Gauge.builder("cipherchat.ai.index.pending", pendingGauge, AtomicLong::get)
                .description("Text messages not yet in the semantic index (sampled)").register(meters);
    }

    /** True when meaning-based search can run: a model is configured, the tables exist and the dimensions fit. */
    public boolean available() {
        return embeddings.configured() && !dimensionMismatch && tablePresent();
    }

    /** What will actually run for a requested mode: without embeddings everything is keyword search. */
    public Mode effective(Mode requested) {
        return available() ? requested : Mode.keyword;
    }

    // ── search ───────────────────────────────────────────────────────────────

    /**
     * Ranked message ids among {@code roomIds}. Hybrid fuses the two rankings by reciprocal rank: a message
     * scores {@code 1/(60+rank)} in each list it appears in, so one that both matches the words and is close
     * in meaning rises to the top without the two scores ever needing a common scale.
     */
    public List<Hit> search(String query, Collection<UUID> roomIds, Mode requested, int limit) {
        return search(query, roomIds, requested, limit, null);
    }

    /** As {@link #search}, but always through the approximate index — the path a very large scope takes. */
    List<Hit> searchApproximate(String query, Collection<UUID> roomIds, Mode requested, int limit) {
        return search(query, roomIds, requested, limit, Boolean.FALSE);
    }

    private List<Hit> search(String query, Collection<UUID> roomIds, Mode requested, int limit, Boolean forceExact) {
        if (roomIds.isEmpty() || query == null || query.isBlank()) return List.of();
        Mode mode = effective(requested);
        int n = Math.min(Math.max(limit, 1), 50);
        if (mode == Mode.keyword) return keyword(query.trim(), roomIds, n);

        String vector;
        try {
            vector = literal(embeddings.embedQuery(clip(query.trim(), MAX_EMBED_CHARS)));
        } catch (EmbeddingClient.InputRejected e) {
            return keyword(query.trim(), roomIds, n);
        }
        boolean exact = forceExact != null ? forceExact : withinExactScan(roomIds);
        boolean relaxed = iterativeScan;
        try {
            return vectorSearch(query.trim(), vector, roomIds, mode, n, exact);
        } catch (RuntimeException e) {
            // The only expected failure is an extension too old for iterative scans; that is now remembered.
            if (!exact && relaxed && !iterativeScan) return vectorSearch(query.trim(), vector, roomIds, mode, n, false);
            throw e;
        }
    }

    /** Whether the caller's rooms hold few enough embedded messages to rank every one of them. Counts no further than it needs to. */
    private boolean withinExactScan(Collection<UUID> roomIds) {
        long seen = jdbc.sql("select count(*) from (select 1 from message_embeddings where chatroom_id in (:rooms) limit :cap) s")
                .param("rooms", roomIds).param("cap", exactScanLimit + 1).query(Long.class).single();
        return seen <= exactScanLimit;
    }

    private List<Hit> vectorSearch(String query, String vector, Collection<UUID> roomIds, Mode mode, int n, boolean exact) {
        String leg = exact ? EXACT_LEG : APPROXIMATE_LEG;
        return tx.execute(status -> {
            if (!exact) relaxVectorScanOrder();
            JdbcClient.StatementSpec statement;
            if (mode == Mode.semantic) {
                statement = jdbc.sql("select s.message_id as id, 1 - s.distance as score, false as by_keyword, true as by_meaning from ("
                        + leg + ") s order by s.distance, s.message_id desc limit :n");
            } else {
                // The keyword leg ORs the query's stems: a question in plain words rarely contains every word of the answer.
                // But one shared word is not a match: "who won the match last night" must not retrieve every message
                // that says "night". A message has to contain at least half of the query's distinct stems.
                statement = jdbc.sql("with sem as (select s.message_id, row_number() over (order by s.distance, s.message_id desc) as rn from ("
                        + leg + """
                        ) s order by rn limit :candidates
                        ), kw as (
                            select m.id as message_id,
                                   row_number() over (order by ts_rank_cd(to_tsvector('english', m.body), t.query) desc, m.id desc) as rn
                            from messages m, (select replace(plainto_tsquery('english', :text)::text, ' & ', ' | ')::tsquery as query,
                                                     tsvector_to_array(to_tsvector('english', :text)) as stems) t
                            where m.chatroom_id in (:rooms) and m.type = 'text' and to_tsvector('english', m.body) @@ t.query
                              and 2 * (select count(*) from unnest(t.stems) stem
                                       where stem = any(tsvector_to_array(to_tsvector('english', m.body)))) >= cardinality(t.stems)
                            order by rn
                            limit :candidates
                        )
                        select coalesce(sem.message_id, kw.message_id) as id,
                               coalesce(1.0 / (:k + sem.rn), 0) + coalesce(1.0 / (:k + kw.rn), 0) as score,
                               kw.rn is not null as by_keyword, sem.rn is not null as by_meaning
                        from sem full outer join kw on kw.message_id = sem.message_id
                        order by score desc, id desc
                        limit :n""")
                        .param("text", query).param("candidates", CANDIDATES).param("k", RRF_K);
            }
            statement = statement.param("q", vector).param("rooms", roomIds).param("model", embeddings.model())
                    .param("far", embeddings.maxDistance()).param("n", n);
            if (!exact) statement = statement.param("texts", NEAREST_TEXTS);
            return statement.query((rs, i) -> new Hit(rs.getLong("id"), rs.getDouble("score"), rs.getBoolean("by_keyword"), rs.getBoolean("by_meaning"))).list();
        });
    }

    /** Whole-word, stemmed search with the search-engine syntax people expect (quotes, OR, -exclude). */
    private List<Hit> keyword(String query, Collection<UUID> roomIds, int n) {
        List<Hit> hits = jdbc.sql("""
                select m.id, ts_rank_cd(to_tsvector('english', m.body), t.query) as score
                from messages m, (select websearch_to_tsquery('english', :text) as query) t
                where m.chatroom_id in (:rooms) and m.type = 'text' and to_tsvector('english', m.body) @@ t.query
                order by score desc, m.id desc
                limit :n""")
                .param("text", query).param("rooms", roomIds).param("n", n)
                .query((rs, i) -> new Hit(rs.getLong("id"), rs.getDouble("score"), true, false)).list();
        if (!hits.isEmpty()) return hits;
        // Partial words and symbols the text parser drops. A bound parameter: no injection, no pattern explosion.
        String escaped = query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_");
        return jdbc.sql("""
                select m.id from messages m
                where m.chatroom_id in (:rooms) and m.type = 'text' and m.body ilike :pattern
                order by m.id desc
                limit :n""")
                .param("rooms", roomIds).param("pattern", "%" + escaped + "%").param("n", n)
                .query((rs, i) -> new Hit(rs.getLong("id"), 0, true, false)).list();
    }

    /**
     * An approximate index returns its nearest neighbours first and filters afterwards, so a filter can leave
     * fewer rows than asked for. Iterative scanning keeps walking the graph until the limit is met. The
     * setting is local to this transaction. An older extension without it is remembered and skipped.
     */
    private void relaxVectorScanOrder() {
        if (!iterativeScan) return;
        try {
            jdbc.sql("select set_config('hnsw.iterative_scan', 'relaxed_order', true)").query(String.class).single();
        } catch (RuntimeException e) {
            iterativeScan = false;
            throw e;        // this transaction is unusable now; search() runs it once more without the setting
        }
    }

    // ── status ───────────────────────────────────────────────────────────────

    /** Sampled, not exact: the counts are refreshed at most every fifteen seconds. */
    public Stats stats() {
        if (!tablePresent()) return new Stats(0, 0);
        long now = System.currentTimeMillis();
        if (now - statsAt > 15_000) {
            long indexed = jdbc.sql("select count(*) from message_embeddings").query(Long.class).single();
            long indexable = jdbc.sql("select count(*) from messages where type = 'text' and body <> ''").query(Long.class).single();
            cachedStats = new Stats(indexed, Math.max(0, indexable - indexed));
            pendingGauge.set(cachedStats.pending());
            statsAt = now;
        }
        return cachedStats;
    }

    private boolean tablePresent() {
        Boolean known = tablePresent;
        if (known != null && known) return true;
        try {
            boolean present = Boolean.TRUE.equals(jdbc.sql(
                    "select to_regclass('message_embeddings') is not null and to_regclass('embedding_texts') is not null").query(Boolean.class).single());
            tablePresent = present;
            return present;
        } catch (RuntimeException e) {
            return false;
        }
    }

    // ── indexing ─────────────────────────────────────────────────────────────

    @Scheduled(fixedDelayString = "${cipherchat.ai.index.interval:PT5S}", initialDelayString = "PT20S")
    public void sweep() {
        if (!enabled || !available()) return;
        try {
            tx.executeWithoutResult(status -> {
                // Transaction-scoped: released at commit or rollback, so a crashed pod can never strand the lock.
                Boolean leader = jdbc.sql("select pg_try_advisory_xact_lock(:key)").param("key", LEADER_LOCK).query(Boolean.class).single();
                if (!Boolean.TRUE.equals(leader)) return;
                // While there is work, keep going for a few seconds rather than one batch per tick: a first
                // backfill of a long history then runs at the model server's speed. New messages are served
                // first on every round, so they never queue behind the backfill.
                long deadline = System.nanoTime() + TICK_BUDGET_NANOS;
                int done;
                do {
                    done = indexTail();
                    if (done < batchSize) done += scrub(batchSize - done);
                } while (done > 0 && System.nanoTime() < deadline);
            });
        } catch (RuntimeException e) {
            // The model server being down is an expected state; the next tick tries again.
            log.debug("Semantic index tick skipped cause={}", e.toString());
        }
    }

    /** New messages: anything among the newest ids without an embedding, newest first. */
    private int indexTail() {
        long newest = jdbc.sql("select coalesce(max(id), 0) from messages").query(Long.class).single();
        List<Row> rows = jdbc.sql("""
                select m.id, m.body, md5(m.body) as hash from messages m
                left join message_embeddings e on e.message_id = m.id
                where m.id > :floor and m.type = 'text' and m.body <> '' and e.message_id is null
                order by m.id desc
                limit :n""")
                .param("floor", Math.max(0, newest - TAIL_SLACK)).param("n", batchSize + unembeddable.size())
                .query((rs, i) -> new Row(rs.getLong("id"), rs.getString("body"), rs.getString("hash"))).list();
        return embedAndStore(rows);
    }

    /** One window of the rolling re-check: missing, edited since embedding, or embedded by another model. */
    private int scrub(int budget) {
        long after = jdbc.sql("select scrub_after from ai_index_state where id = 1").query(Long.class).single();
        long top = jdbc.sql("select coalesce(max(id), 0) from messages").query(Long.class).single();
        if (after >= top) {
            // A lap is complete: every message has been re-checked, so a vector nothing points at is garbage —
            // the text of a message that was edited or deleted. Then start the next lap.
            jdbc.sql("delete from embedding_texts t where not exists (select 1 from message_embeddings e where e.content_hash = t.content_hash)").update();
            after = 0;
        }
        long until = after + scrubWindow;
        List<Row> rows = jdbc.sql("""
                select m.id, m.body, md5(m.body) as hash from messages m
                left join message_embeddings e on e.message_id = m.id
                left join embedding_texts t on t.content_hash = e.content_hash
                where m.id > :after and m.id <= :until and m.type = 'text' and m.body <> ''
                  and (e.message_id is null or e.content_hash <> md5(m.body) or t.content_hash is null or t.model <> :model)
                order by m.id
                limit :n""")
                .param("after", after).param("until", until).param("model", embeddings.model()).param("n", budget + unembeddable.size())
                .query((rs, i) -> new Row(rs.getLong("id"), rs.getString("body"), rs.getString("hash"))).list();
        List<Row> work = rows.stream().filter(r -> !unembeddable.contains(r.id())).limit(budget).toList();
        int stored = embedAndStore(work);
        // A full batch means the window may hold more: resume right after the last row. Otherwise the window is clean.
        long next = work.size() >= budget ? work.getLast().id() : until;
        jdbc.sql("update ai_index_state set scrub_after = :next, updated_at = now() where id = 1").param("next", next).update();
        return stored;
    }

    /** Gives every row a vector — from the model only for texts that do not have one yet — and returns how many messages were indexed. */
    private int embedAndStore(List<Row> candidates) {
        List<Row> rows = candidates.stream().filter(r -> !unembeddable.contains(r.id())).limit(batchSize).toList();
        if (rows.isEmpty()) return 0;

        Map<String, Row> wanted = new LinkedHashMap<>();
        for (Row row : rows) wanted.putIfAbsent(row.hash(), row);
        Set<String> known = new HashSet<>(jdbc.sql("select content_hash from embedding_texts where content_hash in (:hashes) and model = :model")
                .param("hashes", wanted.keySet()).param("model", embeddings.model()).query(String.class).list());
        List<Row> fresh = wanted.values().stream().filter(r -> !known.contains(r.hash())).toList();

        if (!fresh.isEmpty()) {
            List<float[]> vectors = new ArrayList<>(fresh.size());
            try {
                vectors.addAll(embeddings.embed(fresh.stream().map(r -> clip(r.body(), MAX_EMBED_CHARS)).toList()));
            } catch (EmbeddingClient.InputRejected rejected) {
                // One text the model cannot take (far too long in tokens) must not block its neighbours: go one by one.
                // Any other failure means the server is unavailable and ends the tick.
                vectors.clear();
                for (Row row : fresh) vectors.add(embedAlone(row));
            }
            modelCalls.increment(fresh.size());
            for (int i = 0; i < fresh.size(); i++) {
                float[] vector = vectors.get(i);
                if (vector == null) {
                    String hash = fresh.get(i).hash();
                    for (Row row : rows) if (row.hash().equals(hash)) unembeddable.add(row.id());
                    log.warn("A message text could not be embedded and is skipped until restart hash={}", hash);
                    continue;
                }
                if (vector.length != DIMENSIONS) {
                    dimensionMismatch = true;
                    log.error("Embedding model {} returns {} dimensions but the index column holds {}; semantic search is off until the model or the column changes",
                            embeddings.model(), vector.length, DIMENSIONS);
                    return 0;
                }
                jdbc.sql("""
                        insert into embedding_texts (content_hash, embedding, model) values (:hash, cast(:v as vector), :model)
                        on conflict (content_hash) do update set embedding = excluded.embedding, model = excluded.model, created_at = now()""")
                        .param("hash", fresh.get(i).hash()).param("v", literal(vector)).param("model", embeddings.model()).update();
            }
        }

        // Linked by the text each message has now: one edited since it was read is simply left for the next pass,
        // and one deleted since yields no row instead of a foreign-key error.
        int linked = jdbc.sql("""
                insert into message_embeddings (message_id, chatroom_id, content_hash, embedded_at)
                select m.id, m.chatroom_id, md5(m.body), now() from messages m
                where m.id in (:ids) and exists (select 1 from embedding_texts t where t.content_hash = md5(m.body) and t.model = :model)
                on conflict (message_id) do update set content_hash = excluded.content_hash, embedded_at = now()""")
                .param("ids", rows.stream().map(Row::id).toList()).param("model", embeddings.model()).update();
        embedded.increment(linked);
        return linked;
    }

    /** A vector for one text, truncating further each time the model rejects it; null when even a short prefix is refused. */
    private float[] embedAlone(Row row) {
        for (int chars : new int[] {MAX_EMBED_CHARS, 400, 120}) {
            try {
                return embeddings.embed(List.of(clip(row.body(), chars))).getFirst();
            } catch (EmbeddingClient.InputRejected e) {
                // try shorter
            }
        }
        return null;
    }

    // ── helpers ──────────────────────────────────────────────────────────────

    static String clip(String text, int chars) {
        return text.length() <= chars ? text : text.substring(0, chars);
    }

    /** The text form pgvector parses: {@code [0.1,0.2,…]}. */
    static String literal(float[] vector) {
        StringBuilder sb = new StringBuilder(vector.length * 10).append('[');
        for (int i = 0; i < vector.length; i++) {
            if (i > 0) sb.append(',');
            sb.append(vector[i]);
        }
        return sb.append(']').toString();
    }

    /** For tests: embed everything outstanding now instead of waiting for the timer. */
    int drain() {
        int total = 0;
        for (int round = 0; round < 200; round++) {
            Integer done = tx.execute(status -> {
                // Queue behind the timer's tick instead of racing it for the same rows.
                jdbc.sql("select 1 from pg_advisory_xact_lock(:key)").param("key", LEADER_LOCK).query(Integer.class).single();
                return indexTail();
            });
            if (done == null || done == 0) break;
            total += done;
        }
        return total;
    }
}
