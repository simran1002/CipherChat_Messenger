package com.cipherchat.auth;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.time.Duration;
import java.time.Instant;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.data.redis.RedisConnectionFailureException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.ValueOperations;

import com.cipherchat.shared.security.AuthenticatedUser;

class TokenRevocationsTest {

    private static final Duration ACCESS_TTL = Duration.ofMinutes(15);

    @SuppressWarnings("unchecked")
    private final ValueOperations<String, String> values = mock(ValueOperations.class);
    private final StringRedisTemplate redis = mock(StringRedisTemplate.class);
    private final TokenRevocations revocations = new TokenRevocations(redis,
            new SecurityProperties("jwt-secret-that-is-long-enough-for-hmac-256!", ACCESS_TTL, Duration.ofDays(30), Duration.ofMinutes(5), "seal", false));

    private static AuthenticatedUser token(UUID userId, String jti, Instant issuedAt) {
        return new AuthenticatedUser(userId, "a@b.c", "USER", jti, issuedAt);
    }

    @Test
    void aRevokedTokenIdIsRefused_forItsRemainingLifetime() {
        when(redis.opsForValue()).thenReturn(values);
        AuthenticatedUser t = token(UUID.randomUUID(), "jti-1", Instant.now().minusSeconds(60));

        revocations.revokeToken("jti-1", Duration.ofMinutes(14));
        verify(values).set(TokenRevocations.JTI_PREFIX + "jti-1", "1", Duration.ofMinutes(14));

        when(redis.hasKey(TokenRevocations.JTI_PREFIX + "jti-1")).thenReturn(true);
        assertThat(revocations.isRevoked(t)).isTrue();
    }

    @Test
    void revokingAllBefore_catchesTokensIssuedEarlier_butNotOneMintedInTheSameSecond() {
        UUID user = UUID.randomUUID();
        Instant cutoff = Instant.parse("2026-01-01T10:00:00.500Z");
        when(redis.opsForValue()).thenReturn(values);
        when(redis.hasKey(anyString())).thenReturn(false);
        when(values.get(TokenRevocations.BEFORE_PREFIX + user)).thenReturn(String.valueOf(cutoff.toEpochMilli()));

        revocations.revokeAllBefore(user, cutoff);
        verify(values).set(eq(TokenRevocations.BEFORE_PREFIX + user), eq(String.valueOf(cutoff.toEpochMilli())), eq(ACCESS_TTL));

        assertThat(revocations.isRevoked(token(user, "old", cutoff.minusSeconds(2)))).isTrue();
        // iat is truncated to the second: a token minted at 10:00:00.9 (after the cutoff) parses as 10:00:00.
        assertThat(revocations.isRevoked(token(user, "same-second", Instant.parse("2026-01-01T10:00:00Z")))).isFalse();
        assertThat(revocations.isRevoked(token(user, "later", cutoff.plusSeconds(1)))).isFalse();
        // Another user's tokens are untouched.
        assertThat(revocations.isRevoked(token(UUID.randomUUID(), "other", cutoff.minusSeconds(60)))).isFalse();
    }

    @Test
    void aPrincipalWithoutTokenIdentity_isNeverRevoked() {
        when(redis.opsForValue()).thenReturn(values);
        when(values.get(anyString())).thenReturn(String.valueOf(Instant.now().toEpochMilli()));
        assertThat(revocations.isRevoked(new AuthenticatedUser(UUID.randomUUID(), "a@b.c", "USER"))).isFalse();
    }

    @Test
    void failsOpenWhenRedisIsDown() {
        when(redis.opsForValue()).thenReturn(values);
        when(redis.hasKey(anyString())).thenThrow(new RedisConnectionFailureException("down"));
        doThrow(new RedisConnectionFailureException("down")).when(values).set(anyString(), anyString(), eq(ACCESS_TTL));

        assertThat(revocations.isRevoked(token(UUID.randomUUID(), "x", Instant.now()))).isFalse();
        assertThatCode(() -> revocations.revokeAllBefore(UUID.randomUUID(), Instant.now())).doesNotThrowAnyException();
    }

    @Test
    void issuedBeforeTreatsTheWholeIssueSecondAsThePossibleIssueTime() {
        long cutoff = Instant.parse("2026-01-01T10:00:00.500Z").toEpochMilli();
        assertThat(TokenRevocations.issuedBefore(Instant.parse("2026-01-01T09:59:59Z"), cutoff)).isTrue();
        assertThat(TokenRevocations.issuedBefore(Instant.parse("2026-01-01T10:00:00Z"), cutoff)).isFalse();
        // An exact-second cutoff: a token whose second ends exactly at it counts as before.
        assertThat(TokenRevocations.issuedBefore(Instant.parse("2026-01-01T09:59:59Z"), Instant.parse("2026-01-01T10:00:00Z").toEpochMilli())).isTrue();
    }
}
