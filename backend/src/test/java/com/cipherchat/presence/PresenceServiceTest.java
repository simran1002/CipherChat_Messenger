package com.cipherchat.presence;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.time.Duration;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.data.redis.RedisConnectionFailureException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.ValueOperations;

import com.cipherchat.user.UserService;

/** Typing indicators degrade quietly while Redis is down: no exceptions out of the per-second sweep, no ghost expiries. */
class PresenceServiceTest {

    private final StringRedisTemplate redis = mock(StringRedisTemplate.class);
    @SuppressWarnings("unchecked")
    private final ValueOperations<String, String> values = mock(ValueOperations.class);
    private final ApplicationEventPublisher events = mock(ApplicationEventPublisher.class);
    private final PresenceService presence = new PresenceService(mock(PresenceRegistry.class), mock(UserService.class), redis, events, "pod-1", 100);

    private final UUID room = UUID.randomUUID();
    private final UUID user = UUID.randomUUID();

    @Test
    void aRedisOutageDuringTheSweepNeitherThrowsNorExpiresAnyone() {
        when(redis.opsForValue()).thenReturn(values);
        presence.typingStarted(room, user);

        when(redis.hasKey(anyString())).thenThrow(new RedisConnectionFailureException("down"));
        assertThatCode(presence::sweepTyping).doesNotThrowAnyException();
        assertThatCode(presence::sweepTyping).doesNotThrowAnyException();       // second tick: warning throttled, still quiet
        verify(events, never()).publishEvent(any(PresenceService.TypingExpired.class));

        // Redis back and the key gone: the normal expiry path resumes.
        org.mockito.Mockito.reset(redis);
        when(redis.hasKey(anyString())).thenReturn(false);
        presence.sweepTyping();
        ArgumentCaptor<Object> published = ArgumentCaptor.forClass(Object.class);
        verify(events).publishEvent(published.capture());
        assertThat(published.getValue()).isEqualTo(new PresenceService.TypingExpired(room, user));
    }

    @Test
    void typingFramesSurviveARedisOutage() {
        when(redis.opsForValue()).thenReturn(values);
        doThrow(new RedisConnectionFailureException("down")).when(values).set(anyString(), eq("1"), any(Duration.class));
        when(redis.delete(anyString())).thenThrow(new RedisConnectionFailureException("down"));

        assertThatCode(() -> presence.typingStarted(room, user)).doesNotThrowAnyException();
        assertThatCode(() -> presence.typingStopped(room, user)).doesNotThrowAnyException();
        assertThatCode(() -> presence.clearTyping(user)).doesNotThrowAnyException();
    }
}
