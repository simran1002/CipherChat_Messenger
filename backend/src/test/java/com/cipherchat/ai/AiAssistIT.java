package com.cipherchat.ai;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.Map;

import org.junit.jupiter.api.Test;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseEntity;

import com.cipherchat.AbstractIntegrationTest;

/**
 * The test context has no AI endpoint configured. "Not configured" is a deployment state, not a provider failure:
 * it must never count towards the circuit breaker, or five such calls would turn the clear {@code ai_not_configured}
 * into a misleading {@code ai_unavailable} for the next thirty seconds.
 */
class AiAssistIT extends AbstractIntegrationTest {

    @Test
    void notConfiguredIsReportedAsSuch_andNeverTripsTheBreaker() {
        Session s = register("Ai Curious");
        // More than the breaker's minimum-number-of-calls (5), well under the per-user AI budget (20/min).
        for (int i = 0; i < 8; i++) {
            ResponseEntity<Map> res = http().post().uri("/api/v1/ai/tone")
                    .header(HttpHeaders.AUTHORIZATION, s.bearer())
                    .body(Map.of("message", "could you please review this draft when you have a moment"))
                    .retrieve().toEntity(Map.class);
            assertThat(res.getStatusCode().value()).as("call " + i).isEqualTo(503);
            assertThat(res.getBody()).as("call " + i).containsEntry("code", "ai_not_configured");
        }
    }
}
