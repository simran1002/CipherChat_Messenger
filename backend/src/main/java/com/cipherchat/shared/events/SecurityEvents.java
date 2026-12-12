package com.cipherchat.shared.events;

import java.util.UUID;

/**
 * In-process security events. Not externalized: they exist so the auth module can ask the
 * real-time gateway to act (close sockets) without depending on it.
 */
public final class SecurityEvents {

    private SecurityEvents() {
    }

    /**
     * Access for {@code userId} was revoked — one token when {@code jti} is set (logout), every
     * token issued so far when it is null (password change, session revocation, refresh reuse).
     * Live WebSocket sessions authenticated with a revoked token must be closed on every replica.
     */
    public record AccessRevoked(UUID userId, String jti) {
    }
}
