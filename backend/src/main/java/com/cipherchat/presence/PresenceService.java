package com.cipherchat.presence;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.dao.DataAccessException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

import com.cipherchat.shared.events.MessagingEvents.UserOffline;
import com.cipherchat.shared.events.MessagingEvents.UserOnline;
import com.cipherchat.user.PresenceStatus;
import com.cipherchat.user.UserService;
import com.cipherchat.user.UserView;

/**
 * Presence lifecycle. Session bookkeeping is delegated to Redis so the roster
 * is identical on every replica; DB writes (is_online / last_seen) are
 * best-effort bookkeeping off the hot path.
 *
 * <p>Typing indicators are Redis keys with a 4-second TTL. Each instance
 * sweeps the keys <em>it</em> started once a second and raises
 * {@link TypingExpired} when one is gone — no ghost typers, and if the owning
 * pod dies its keys simply expire.
 */
@Service
public class PresenceService {

    private static final Logger log = LoggerFactory.getLogger(PresenceService.class);
    private static final Duration TYPING_TTL = Duration.ofSeconds(4);
    static final Duration REDIS_WARN_INTERVAL = Duration.ofMinutes(1);

    /** Raised in-process when a typing indicator times out; the gateway fans it out. */
    public record TypingExpired(UUID chatroomId, UUID userId) {
    }

    public record RosterEntry(String userId, String name, String dp, String presenceStatus, String presenceNote) {
    }

    /** Bounded: the first {@code rosterCap} entries plus the real total. */
    public record Roster(int total, List<RosterEntry> users) {
    }

    private final PresenceRegistry registry;
    private final UserService users;
    private final StringRedisTemplate redis;
    private final ApplicationEventPublisher events;
    private final String pod;
    private final int rosterCap;
    /** typing keys this instance started: "room:user" → expiry deadline (local index for the sweep). */
    private final Map<String, Instant> typingOwned = new ConcurrentHashMap<>();
    private final AtomicLong lastRedisWarnAt = new AtomicLong();

    public PresenceService(PresenceRegistry registry, UserService users, StringRedisTemplate redis,
                           ApplicationEventPublisher events,
                           @Value("${HOSTNAME:local}") String pod,
                           @Value("${cipherchat.presence.roster-cap}") int rosterCap) {
        this.registry = registry;
        this.users = users;
        this.redis = redis;
        this.events = events;
        this.pod = pod;
        this.rosterCap = rosterCap;
    }

    /** A socket connected. Returns true when the user just came online (first session anywhere). */
    public boolean connected(UUID userId) {
        Optional<UserView> user = users.find(userId);
        if (user.isEmpty()) return false;
        UserView u = user.get();
        boolean cameOnline = registry.connect(new PresenceRegistry.Entry(
                userId, u.name(), u.dp(), u.presenceStatus().value(), u.presenceNote()));
        if (cameOnline) {
            users.setOnline(userId, true);
            events.publishEvent(new UserOnline(UUID.randomUUID(), Instant.now(), userId, pod));
            log.info("User online userId={} pod={}", userId, pod);
        }
        return cameOnline;
    }

    /** A socket disconnected. Returns true when the user's last session is gone. */
    public boolean disconnected(UUID userId) {
        boolean wentOffline = registry.disconnect(userId);
        if (wentOffline) {
            users.setOnline(userId, false);
            events.publishEvent(new UserOffline(UUID.randomUUID(), Instant.now(), userId, pod));
            log.info("User offline userId={} pod={}", userId, pod);
        }
        return wentOffline;
    }

    /** Heartbeat: refresh the TTL; self-heal if the entry expired while the socket stayed up. */
    public boolean heartbeat(UUID userId) {
        if (registry.isOnline(userId)) {
            registry.touch(userId);
            return false;
        }
        return connected(userId);
    }

    public void updateStatus(UUID userId, PresenceStatus status, String note) {
        UserView updated = users.setPresence(userId, status, note);
        registry.update(userId, updated.presenceStatus().value(), updated.presenceNote());
    }

    public Roster roster() {
        List<PresenceRegistry.Entry> all = registry.list();
        List<RosterEntry> shown = all.stream().limit(rosterCap)
                .map(e -> new RosterEntry(e.userId().toString(), e.name(), e.dp(), e.status(), e.note()))
                .toList();
        return new Roster(all.size(), shown);
    }

    // ── typing ───────────────────────────────────────────────────────────────

    // Typing indicators are best-effort: a Redis outage degrades them, it must not fail the socket frame
    // that carried them, and the per-second sweep must not turn the outage into a log flood.

    public void typingStarted(UUID chatroomId, UUID userId) {
        String key = typingKey(chatroomId, userId);
        try {
            redis.opsForValue().set(key, "1", TYPING_TTL);
        } catch (DataAccessException e) {
            warnRedisDown(e);
            return;
        }
        typingOwned.put(chatroomId + ":" + userId, Instant.now().plus(TYPING_TTL));
    }

    public void typingStopped(UUID chatroomId, UUID userId) {
        typingOwned.remove(chatroomId + ":" + userId);
        try {
            redis.delete(typingKey(chatroomId, userId));
        } catch (DataAccessException e) {
            warnRedisDown(e);
        }
    }

    public void clearTyping(UUID userId) {
        typingOwned.keySet().removeIf(k -> {
            if (k.endsWith(":" + userId)) {
                try {
                    redis.delete("typing:" + k);
                } catch (DataAccessException e) {
                    warnRedisDown(e);
                }
                return true;
            }
            return false;
        });
    }

    @Scheduled(fixedDelay = 1000)
    public void sweepTyping() {
        Instant now = Instant.now();
        for (Map.Entry<String, Instant> owned : typingOwned.entrySet()) {
            String k = owned.getKey();
            boolean expired = now.isAfter(owned.getValue());
            if (!expired) {
                try {
                    expired = !Boolean.TRUE.equals(redis.hasKey("typing:" + k));
                } catch (DataAccessException e) {
                    warnRedisDown(e);
                    return;     // unknown state: keep the local index, let the deadline decide next tick
                }
            }
            if (expired) {
                typingOwned.remove(k);
                int i = k.indexOf(':');
                events.publishEvent(new TypingExpired(UUID.fromString(k.substring(0, i)), UUID.fromString(k.substring(i + 1))));
            }
        }
    }

    /** At most one WARN per minute per instance, however many frames or sweep ticks fail meanwhile. */
    private void warnRedisDown(DataAccessException e) {
        long now = System.currentTimeMillis();
        long last = lastRedisWarnAt.get();
        if (now - last >= REDIS_WARN_INTERVAL.toMillis() && lastRedisWarnAt.compareAndSet(last, now)) {
            log.warn("Presence Redis unavailable (typing indicators degraded) cause={}", e.getMostSpecificCause().getMessage());
        }
    }

    private static String typingKey(UUID chatroomId, UUID userId) {
        return "typing:" + chatroomId + ":" + userId;
    }
}
