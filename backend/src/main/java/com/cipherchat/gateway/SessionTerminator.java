package com.cipherchat.gateway;

import java.util.UUID;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

import com.cipherchat.shared.events.SecurityEvents.AccessRevoked;

/**
 * Closes a user's live sockets when their access is revoked. The request travels over the
 * {@code ws:control} Redis channel so every replica closes the sessions it holds — the socket a
 * revoked token opened is rarely on the replica that handled the logout.
 */
@Component
public class SessionTerminator {

    private static final Logger log = LoggerFactory.getLogger(SessionTerminator.class);

    private final RedisFanout fanout;

    public SessionTerminator(RedisFanout fanout) {
        this.fanout = fanout;
    }

    @EventListener
    public void on(AccessRevoked e) {
        terminate(e.userId(), e.jti());
    }

    /** Close the user's sessions on every replica; only those opened with {@code jti} when it is given. */
    public void terminate(UUID userId, String jti) {
        log.info("Closing sockets userId={} scope={}", userId, jti == null ? "all" : "token");
        fanout.closeSessions(userId, jti);
    }
}
