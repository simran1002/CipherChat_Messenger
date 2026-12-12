package com.cipherchat.shared.security;

import java.time.Instant;
import java.util.UUID;

/**
 * The authenticated principal placed in the security context by the JWT
 * filter (HTTP) and the STOMP channel interceptor (WebSocket). Immutable and
 * minimal on purpose — anything else is a database lookup by {@code id}.
 *
 * <p>{@code jti} and {@code issuedAt} identify the token itself, not the user: they are what
 * revocation checks against, and are null on a principal built before a token exists.
 */
public record AuthenticatedUser(UUID id, String email, String role, String jti, Instant issuedAt) {

    public AuthenticatedUser(UUID id, String email, String role) {
        this(id, email, role, null, null);
    }

    public boolean isAdmin() {
        return "ADMIN".equals(role);
    }
}
