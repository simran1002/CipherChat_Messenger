package com.cipherchat.auth;

import java.time.Duration;
import java.time.Instant;
import java.util.UUID;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DataAccessException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;

import com.cipherchat.shared.security.AuthenticatedUser;

/**
 * Early revocation for otherwise stateless access tokens. Two Redis keys, both bounded by the
 * access-token TTL so nothing here outlives the token it refers to:
 *
 * <pre>
 *   revoked_jti:&lt;jti&gt;         one token (logout)
 *   revoked_before:&lt;userId&gt;   every token issued before an instant (password change,
 *                             session revocation, refresh-token reuse)
 * </pre>
 *
 * <p>Fails OPEN like the rate limiter: a Redis blip must not sign everyone out. The 15-minute
 * expiry still bounds a revoked token's life.
 */
@Component
public class TokenRevocations {

    private static final Logger log = LoggerFactory.getLogger(TokenRevocations.class);
    static final String JTI_PREFIX = "revoked_jti:";
    static final String BEFORE_PREFIX = "revoked_before:";

    private final StringRedisTemplate redis;
    private final Duration accessTokenTtl;

    public TokenRevocations(StringRedisTemplate redis, SecurityProperties props) {
        this.redis = redis;
        this.accessTokenTtl = props.accessTokenTtl();
    }

    /** Revoke one token; {@code remainingTtl} is how long it would otherwise stay valid. */
    public void revokeToken(String jti, Duration remainingTtl) {
        if (jti == null) return;
        Duration ttl = remainingTtl == null || remainingTtl.isNegative() || remainingTtl.isZero() ? Duration.ofSeconds(1) : remainingTtl;
        try {
            redis.opsForValue().set(JTI_PREFIX + jti, "1", ttl);
        } catch (DataAccessException e) {
            log.warn("Token revocation not recorded (Redis unavailable) jti={} cause={}", jti, e.getMostSpecificCause().getMessage());
        }
    }

    /** Revoke every access token of {@code userId} issued before {@code at} — including the caller's own current one. */
    public void revokeAllBefore(UUID userId, Instant at) {
        try {
            redis.opsForValue().set(BEFORE_PREFIX + userId, String.valueOf(at.toEpochMilli()), accessTokenTtl);
        } catch (DataAccessException e) {
            log.warn("User-wide token revocation not recorded (Redis unavailable) userId={} cause={}", userId, e.getMostSpecificCause().getMessage());
        }
    }

    public boolean isRevoked(AuthenticatedUser user) {
        try {
            if (user.jti() != null && Boolean.TRUE.equals(redis.hasKey(JTI_PREFIX + user.jti()))) {
                return true;
            }
            String cutoff = redis.opsForValue().get(BEFORE_PREFIX + user.id());
            return cutoff != null && user.issuedAt() != null && issuedBefore(user.issuedAt(), Long.parseLong(cutoff));
        } catch (DataAccessException e) {
            log.warn("Token revocation check skipped (Redis unavailable, failing open) userId={} cause={}", user.id(), e.getMostSpecificCause().getMessage());
            return false;
        }
    }

    /**
     * {@code iat} has one-second precision (the real issue time is anywhere from iat up to one second later),
     * while the cutoff is exact. A token counts as issued before the cutoff only when its whole possible issue
     * window is: the alternative would revoke the token a client mints by refreshing in the same second as a
     * password change, and send it into a refresh loop.
     */
    static boolean issuedBefore(Instant issuedAt, long cutoffMillis) {
        return (issuedAt.getEpochSecond() + 1) * 1000 <= cutoffMillis;
    }
}
