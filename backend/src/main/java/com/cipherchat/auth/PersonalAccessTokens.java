package com.cipherchat.auth;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import com.cipherchat.shared.api.ApiException;
import com.cipherchat.shared.security.AuthenticatedUser;
import com.cipherchat.user.UserService;

/**
 * Personal access tokens: long-lived credentials a user creates for an external agent, as opposed to the
 * short-lived session tokens a browser holds.
 *
 * <p>They are deliberately weak credentials. A token is accepted by one endpoint only (the tool endpoint),
 * carries one read-only scope, expires, can be revoked individually, and dies with a password change.
 * It cannot be exchanged for a session, cannot create further tokens, and cannot reach any other API.
 *
 * <p>Storage follows the rule for any bearer secret: only a SHA-256 digest is kept, so reading the table
 * yields nothing usable; the secret is shown once, when it is created. The secret is 256 random bits, which
 * is why a plain fast digest (not a password hash) is the right tool: there is nothing to brute-force.
 */
@Service
public class PersonalAccessTokens {

    public static final String PREFIX = "ccpat_";
    public static final String SCOPE = "mcp:read";
    static final int MAX_PER_USER = 10;

    public record TokenView(String id, String name, List<String> scopes, Instant createdAt, Instant lastUsedAt, Instant expiresAt) {
    }

    /** {@code token} is the secret; this is the only time it exists outside the caller's hands. */
    public record Created(String id, String name, String token, Instant expiresAt) {
    }

    private final JdbcClient jdbc;
    private final UserService users;
    private final SecureRandom random = new SecureRandom();

    public PersonalAccessTokens(JdbcClient jdbc, UserService users) {
        this.jdbc = jdbc;
        this.users = users;
    }

    @Transactional
    public Created create(UUID userId, String name, int expiresInDays) {
        String label = name == null ? "" : name.strip();
        if (label.isEmpty() || label.length() > 60) throw ApiException.badRequest("invalid_name", "Give the token a name of 1 to 60 characters.");
        if (expiresInDays < 1 || expiresInDays > 365) throw ApiException.badRequest("invalid_expiry", "expiresInDays must be between 1 and 365.");
        long live = jdbc.sql("select count(*) from personal_access_tokens where user_id = :u and expires_at > now()").param("u", userId).query(Long.class).single();
        if (live >= MAX_PER_USER) throw ApiException.conflict("too_many_tokens", "You already have " + MAX_PER_USER + " active tokens. Revoke one first.");

        byte[] secret = new byte[32];
        random.nextBytes(secret);
        String token = PREFIX + Base64.getUrlEncoder().withoutPadding().encodeToString(secret);
        Instant expiresAt = Instant.now().plus(Duration.ofDays(expiresInDays));
        UUID id = jdbc.sql("""
                insert into personal_access_tokens (user_id, name, token_hash, scopes, expires_at)
                values (:u, :name, :hash, :scopes, :expires) returning id""")
                .param("u", userId).param("name", label).param("hash", digest(token)).param("scopes", SCOPE)
                .param("expires", OffsetDateTime.ofInstant(expiresAt, ZoneOffset.UTC))
                .query(UUID.class).single();
        return new Created(id.toString(), label, token, expiresAt);
    }

    @Transactional(readOnly = true)
    public List<TokenView> list(UUID userId) {
        return jdbc.sql("""
                select id, name, scopes, created_at, last_used_at, expires_at from personal_access_tokens
                where user_id = :u and expires_at > now() order by created_at desc""")
                .param("u", userId)
                .query((rs, i) -> new TokenView(rs.getString("id"), rs.getString("name"), List.of(rs.getString("scopes").split(",")),
                        rs.getTimestamp("created_at").toInstant(),
                        rs.getTimestamp("last_used_at") == null ? null : rs.getTimestamp("last_used_at").toInstant(),
                        rs.getTimestamp("expires_at").toInstant()))
                .list();
    }

    @Transactional
    public boolean revoke(UUID userId, UUID tokenId) {
        return jdbc.sql("delete from personal_access_tokens where id = :id and user_id = :u").param("id", tokenId).param("u", userId).update() > 0;
    }

    /** Every token of the user: called when the password changes, like the user's other credentials. */
    @Transactional
    public int revokeAll(UUID userId) {
        return jdbc.sql("delete from personal_access_tokens where user_id = :u").param("u", userId).update();
    }

    /** The user a presented secret belongs to, if it is a live token. Records use at most once a minute. */
    @Transactional
    public Optional<AuthenticatedUser> authenticate(String presented) {
        if (presented == null || !presented.startsWith(PREFIX) || presented.length() > 100) return Optional.empty();
        Optional<UUID[]> row = jdbc.sql("select id, user_id from personal_access_tokens where token_hash = :hash and expires_at > now()")
                .param("hash", digest(presented))
                .query((rs, i) -> new UUID[] {rs.getObject("id", UUID.class), rs.getObject("user_id", UUID.class)}).optional();
        if (row.isEmpty()) return Optional.empty();
        jdbc.sql("""
                update personal_access_tokens set last_used_at = now()
                where id = :id and (last_used_at is null or last_used_at < now() - interval '1 minute')""")
                .param("id", row.get()[0]).update();
        return users.find(row.get()[1]).map(u -> new AuthenticatedUser(u.id(), u.email(), u.role().name()));
    }

    static String digest(String token) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(token.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
