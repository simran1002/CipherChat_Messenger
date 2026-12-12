package com.cipherchat.chatroom;

import java.time.Instant;
import java.util.List;
import java.util.UUID;
import java.util.function.LongFunction;
import java.util.function.LongSupplier;

import org.springframework.context.ApplicationEventPublisher;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

import com.cipherchat.chatroom.ChatroomRepositories.Messages;
import com.cipherchat.chatroom.ChatroomRepositories.ReadStates;
import com.cipherchat.shared.events.MessagingEvents.MessageSent;

/**
 * The transactional core of a send, isolated in its own bean so that
 * {@link MessageService} can catch a unique-constraint violation from the
 * database backstop <em>after</em> this transaction has rolled back and treat
 * it as the duplicate it is. (Catching inside the same transaction would leave
 * it marked rollback-only and poison every later statement.)
 *
 * <p>The {@link MessageSent} event is published inside this transaction:
 * Spring Modulith writes it to the event-publication table in the same
 * commit, then externalizes it to Kafka. If the process dies between commit
 * and publish, the outstanding publication is replayed on restart — the
 * message and its event are atomic.
 *
 * <p><b>Commit order equals sequence order within a room.</b> The sequence
 * number is allocated <em>inside</em> this transaction, after taking a
 * per-room advisory lock that is held until commit. Allocating before the
 * transaction (as this used to) let a slower sender's seq 7 become visible
 * after seq 8: a client that had already synced up to 8 would then never ask
 * for 7 again, and live frames could arrive out of order. With the lock, a
 * reader can never observe a gap below the highest visible sequence, so a
 * plain "everything after my cursor" query is complete. The cost is one
 * extra statement per send and serialising inserts <em>per room</em> — other
 * rooms are unaffected — for the few milliseconds the transaction lasts.
 */
@Component
class MessagePersistence {

    /** First key of the two-key advisory lock form: its own namespace, apart from every single-key lock. */
    static final int ROOM_LOCK_CLASS = 0x524F4F4D;   // "ROOM"

    private final Messages messages;
    private final ReadStates readStates;
    private final ApplicationEventPublisher events;
    private final JdbcClient jdbc;

    MessagePersistence(Messages messages, ReadStates readStates, ApplicationEventPublisher events, JdbcClient jdbc) {
        this.messages = messages;
        this.readStates = readStates;
        this.events = events;
        this.jdbc = jdbc;
    }

    /**
     * @param nextSequence allocates the room's next sequence number; called while the room lock is held
     * @param sequenced    builds the row to insert from that number
     */
    @Transactional(propagation = Propagation.REQUIRES_NEW)
    Message persist(UUID roomId, LongSupplier nextSequence, LongFunction<Message> sequenced, String senderName) {
        // Transaction-scoped: released at commit or rollback, so a crashed pod can never strand it. Two rooms whose
        // ids hash alike merely queue behind each other; correctness never depends on the key being unique.
        jdbc.sql("select 1 from pg_advisory_xact_lock(:cls, :room)")
                .param("cls", ROOM_LOCK_CLASS).param("room", roomId.hashCode()).query(Integer.class).single();
        Message saved = messages.save(sequenced.apply(nextSequence.getAsLong()));
        // The sender has, by definition, read their own message.
        readStates.advance(saved.getSenderId(), saved.getChatroomId(), saved.getSequenceNumber());
        events.publishEvent(new MessageSent(
                UUID.randomUUID(), Instant.now(),
                saved.getChatroomId(), saved.getId(), saved.getSequenceNumber(),
                saved.getSenderId(), senderName,
                preview(saved), List.of(saved.getMentions())));
        return saved;
    }

    static String preview(Message m) {
        return switch (m.getType()) {
            case text -> m.getBody().length() > 120 ? m.getBody().substring(0, 120) + "…" : m.getBody();
            case image -> "📷 Photo";
            case audio -> "🎤 Voice message";
            case file -> "📎 " + (m.getFileName() == null ? "File" : m.getFileName());
            case location -> "📍 Location";
        };
    }
}
