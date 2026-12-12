package com.cipherchat.auth;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.startsWith;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import java.time.Instant;
import java.util.Optional;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.data.redis.RedisConnectionFailureException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.ValueOperations;
import org.springframework.security.crypto.password.PasswordEncoder;

/** The TOTP replay guard: one accepted code per 30-second step, remembered in Redis; open when Redis is down. */
class TwoFactorServiceTest {

    private final TwoFactorRepository repo = mock(TwoFactorRepository.class);
    private final SecretBox secretBox = mock(SecretBox.class);
    private final PasswordEncoder encoder = mock(PasswordEncoder.class);
    private final StringRedisTemplate redis = mock(StringRedisTemplate.class);
    @SuppressWarnings("unchecked")
    private final ValueOperations<String, String> values = mock(ValueOperations.class);
    private final TwoFactorService service = new TwoFactorService(repo, secretBox, encoder, redis);

    private final UUID userId = UUID.randomUUID();
    private final String secret = Totp.generateSecret();

    private String enrol() {
        TwoFactor tf = new TwoFactor(userId, "sealed");
        tf.enable(new String[0]);
        when(repo.findById(userId)).thenReturn(Optional.of(tf));
        when(secretBox.open("sealed")).thenReturn(secret);
        when(redis.opsForValue()).thenReturn(values);
        return Totp.code(secret, Instant.now().getEpochSecond() / Totp.STEP_SECONDS);
    }

    @Test
    void theSameCodeIsAcceptedOnce_andRefusedWhenPresentedAgain() {
        String code = enrol();
        when(values.setIfAbsent(startsWith("totp_used:" + userId + ":"), eq("1"), eq(TwoFactorService.USED_STEP_TTL)))
                .thenReturn(true, false);

        assertThat(service.verifyLogin(userId, code).ok()).isTrue();
        assertThat(service.verifyLogin(userId, code).ok()).as("replay of an already used step").isFalse();
    }

    @Test
    void aWrongCodeNeverClaimsAStep() {
        enrol();
        assertThat(service.verifyLogin(userId, "000000").ok()).isFalse();
        org.mockito.Mockito.verifyNoInteractions(values);
    }

    @Test
    void failsOpenWhenRedisIsDown() {
        String code = enrol();
        when(values.setIfAbsent(anyString(), anyString(), eq(TwoFactorService.USED_STEP_TTL)))
                .thenThrow(new RedisConnectionFailureException("down"));

        assertThat(service.verifyLogin(userId, code).ok()).isTrue();
    }
}
