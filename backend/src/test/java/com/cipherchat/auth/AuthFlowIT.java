package com.cipherchat.auth;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.Map;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.simple.JdbcClient;

import com.cipherchat.AbstractIntegrationTest;

class AuthFlowIT extends AbstractIntegrationTest {

    /** Listed in {@code cipherchat.security.admin-emails} on the shared test context. */
    static final String ADMIN_EMAIL = "admin-it@it.test";
    static final String PASSWORD = "correct horse battery staple";

    @Autowired
    JdbcClient jdbc;

    private ResponseEntity<Map> me(String bearer) {
        return http().get().uri("/api/v1/users/me").header(HttpHeaders.AUTHORIZATION, bearer).retrieve().toEntity(Map.class);
    }

    /** {@code iat} has one-second precision; a revocation must land in a later second than the token to be testable. */
    private static void awaitNextSecond() throws InterruptedException {
        Thread.sleep(1050 - System.currentTimeMillis() % 1000);
    }

    /** The configured admin address is registered once per database; later runs (or re-runs) sign in instead. */
    @SuppressWarnings("unchecked")
    private Session adminSession() {
        ResponseEntity<Map> res = http().post().uri("/api/v1/auth/register")
                .body(Map.of("name", "Admin It", "email", ADMIN_EMAIL, "password", PASSWORD)).retrieve().toEntity(Map.class);
        if (res.getStatusCode().value() == 409) {
            res = http().post().uri("/api/v1/auth/login").body(Map.of("email", ADMIN_EMAIL, "password", PASSWORD)).retrieve().toEntity(Map.class);
        }
        assertThat(res.getStatusCode().is2xxSuccessful()).as("admin sign-in: " + res.getBody()).isTrue();
        Map<String, Object> user = (Map<String, Object>) res.getBody().get("user");
        return new Session(UUID.fromString((String) user.get("id")), ADMIN_EMAIL, (String) res.getBody().get("token"),
                firstCookie(res.getHeaders(), "CC_Refresh"));
    }

    @Test
    void registerLoginAndReadProfile() {
        Session s = register("Ada Lovelace");
        assertThat(s.token()).isNotBlank();
        assertThat(s.refreshCookie()).startsWith("CC_Refresh=");

        ResponseEntity<Map> me = http().get().uri("/api/v1/users/me")
                .header(HttpHeaders.AUTHORIZATION, s.bearer()).retrieve().toEntity(Map.class);
        assertThat(me.getStatusCode().value()).isEqualTo(200);
        assertThat(me.getBody()).containsEntry("email", s.email()).containsEntry("name", "Ada Lovelace")
                .doesNotContainKey("passwordHash");

        ResponseEntity<Map> login = http().post().uri("/api/v1/auth/login")
                .body(Map.of("email", s.email(), "password", "correct horse battery staple"))
                .retrieve().toEntity(Map.class);
        assertThat(login.getStatusCode().value()).isEqualTo(200);
        assertThat(login.getBody()).containsKey("token");
    }

    @Test
    void wrongPasswordIsA401ProblemDetail_withStableCode() {
        Session s = register("Bad Pass");
        ResponseEntity<Map> res = http().post().uri("/api/v1/auth/login")
                .body(Map.of("email", s.email(), "password", "definitely-not-it"))
                .retrieve().toEntity(Map.class);
        assertThat(res.getStatusCode().value()).isEqualTo(401);
        assertThat(res.getHeaders().getContentType().toString()).contains("problem+json");
        assertThat(res.getBody()).containsEntry("code", "bad_credentials").containsKey("requestId");
    }

    @Test
    void unauthenticatedRequestsAreRejected() {
        ResponseEntity<Map> res = http().get().uri("/api/v1/users/me").retrieve().toEntity(Map.class);
        assertThat(res.getStatusCode().value()).isEqualTo(401);

        ResponseEntity<Map> bad = http().get().uri("/api/v1/users/me")
                .header(HttpHeaders.AUTHORIZATION, "Bearer nope.nope.nope").retrieve().toEntity(Map.class);
        assertThat(bad.getStatusCode().value()).isEqualTo(401);
    }

    @Test
    void refreshRotates_andAReplayedCookieIsRejected() {
        Session s = register("Rotator");

        ResponseEntity<Map> first = http().post().uri("/api/v1/auth/refresh")
                .header(HttpHeaders.COOKIE, s.refreshCookie()).retrieve().toEntity(Map.class);
        assertThat(first.getStatusCode().value()).isEqualTo(200);
        assertThat(first.getBody()).containsKey("token");
        String rotated = firstCookie(first.getHeaders(), "CC_Refresh");
        assertThat(rotated).isNotNull().isNotEqualTo(s.refreshCookie());

        // The consumed token must not work twice — that's the whole point of rotation.
        ResponseEntity<Map> replay = http().post().uri("/api/v1/auth/refresh")
                .header(HttpHeaders.COOKIE, s.refreshCookie()).retrieve().toEntity(Map.class);
        assertThat(replay.getStatusCode().value()).isEqualTo(401);
        assertThat(replay.getBody()).containsEntry("code", "refresh_invalid");

        // …while the rotated one does.
        ResponseEntity<Map> second = http().post().uri("/api/v1/auth/refresh")
                .header(HttpHeaders.COOKIE, rotated).retrieve().toEntity(Map.class);
        assertThat(second.getStatusCode().value()).isEqualTo(200);
    }

    @Test
    void logoutRevokesTheRefreshToken() {
        Session s = register("Leaver");
        ResponseEntity<Map> out = http().post().uri("/api/v1/auth/logout")
                .header(HttpHeaders.AUTHORIZATION, s.bearer())
                .header(HttpHeaders.COOKIE, s.refreshCookie()).retrieve().toEntity(Map.class);
        assertThat(out.getStatusCode().value()).isEqualTo(200);

        ResponseEntity<Map> refresh = http().post().uri("/api/v1/auth/refresh")
                .header(HttpHeaders.COOKIE, s.refreshCookie()).retrieve().toEntity(Map.class);
        assertThat(refresh.getStatusCode().value()).isEqualTo(401);
    }

    @Test
    void validationErrorsListFields() {
        ResponseEntity<Map> res = http().post().uri("/api/v1/auth/register")
                .body(Map.of("name", "", "email", "not-an-email", "password", "short"))
                .retrieve().toEntity(Map.class);
        assertThat(res.getStatusCode().value()).isEqualTo(400);
        assertThat(res.getBody()).containsEntry("code", "validation_failed");
        @SuppressWarnings("unchecked")
        Map<String, Object> fields = (Map<String, Object>) res.getBody().get("fields");
        assertThat(fields).containsKeys("name", "email", "password");
    }

    // ── error mapping: client mistakes are 4xx problem documents, never the 500 catch-all ──

    @Test
    void malformedJsonIsA400WithAStableCode() {
        ResponseEntity<Map> res = http().post().uri("/api/v1/auth/login")
                .contentType(MediaType.APPLICATION_JSON).body("{\"email\": \"a@b.c\", ").retrieve().toEntity(Map.class);
        assertThat(res.getStatusCode().value()).isEqualTo(400);
        assertThat(res.getBody()).containsEntry("code", "malformed_json").containsKey("requestId");
    }

    @Test
    void aBadUuidInThePathIsA400_notA500() {
        Session s = register("Path Typo");
        ResponseEntity<Map> res = http().get().uri("/api/v1/chatrooms/not-a-uuid/messages")
                .header(HttpHeaders.AUTHORIZATION, s.bearer()).retrieve().toEntity(Map.class);
        assertThat(res.getStatusCode().value()).isEqualTo(400);
        assertThat(res.getBody()).containsEntry("code", "invalid_parameter");
    }

    @Test
    void theWrongHttpMethodIsA405() {
        ResponseEntity<Map> res = http().get().uri("/api/v1/auth/register").retrieve().toEntity(Map.class);
        assertThat(res.getStatusCode().value()).isEqualTo(405);
        assertThat(res.getBody()).containsEntry("code", "method_not_allowed");
    }

    // ── access-token revocation: a stateless token must not outlive its session ──

    @Test
    void logoutRevokesTheAccessTokenToo() {
        Session s = register("Signed Out");
        assertThat(me(s.bearer()).getStatusCode().value()).isEqualTo(200);

        ResponseEntity<Map> out = http().post().uri("/api/v1/auth/logout")
                .header(HttpHeaders.AUTHORIZATION, s.bearer()).header(HttpHeaders.COOKIE, s.refreshCookie()).retrieve().toEntity(Map.class);
        assertThat(out.getStatusCode().value()).isEqualTo(200);

        ResponseEntity<Map> after = me(s.bearer());
        assertThat(after.getStatusCode().value()).isEqualTo(401);
        assertThat(after.getBody()).containsEntry("code", "token_revoked");
    }

    @Test
    void changingThePasswordRevokesEveryAccessTokenIssuedBefore_andTheCurrentDeviceRefreshesPastIt() throws Exception {
        Session s = register("Rotating Secret");
        awaitNextSecond();

        ResponseEntity<Map> changed = http().post().uri("/api/v1/auth/password")
                .header(HttpHeaders.AUTHORIZATION, s.bearer()).header(HttpHeaders.COOKIE, s.refreshCookie())
                .body(Map.of("currentPassword", PASSWORD, "newPassword", "an even longer passphrase")).retrieve().toEntity(Map.class);
        assertThat(changed.getStatusCode().value()).isEqualTo(200);

        // The caller's own token is among those revoked (another device's token id is unknown, so the cut is user-wide)…
        ResponseEntity<Map> stale = me(s.bearer());
        assertThat(stale.getStatusCode().value()).isEqualTo(401);
        assertThat(stale.getBody()).containsEntry("code", "token_revoked");

        // …but its refresh token survived, so the client recovers silently with a token minted after the cut.
        ResponseEntity<Map> refreshed = http().post().uri("/api/v1/auth/refresh")
                .header(HttpHeaders.COOKIE, s.refreshCookie()).retrieve().toEntity(Map.class);
        assertThat(refreshed.getStatusCode().value()).isEqualTo(200);
        assertThat(me("Bearer " + refreshed.getBody().get("token")).getStatusCode().value()).isEqualTo(200);
    }

    // ── actuator and admin ──

    @Test
    void actuatorIsAdminOnly_exceptTheProbesAndTheScrapeEndpoint() {
        Session s = register("Curious User");
        ResponseEntity<Map> metrics = http().get().uri("/actuator/metrics")
                .header(HttpHeaders.AUTHORIZATION, s.bearer()).retrieve().toEntity(Map.class);
        assertThat(metrics.getStatusCode().value()).isEqualTo(403);
        assertThat(http().get().uri("/actuator/metrics").retrieve().toEntity(Map.class).getStatusCode().value()).isEqualTo(401);

        assertThat(http().get().uri("/actuator/health").retrieve().toEntity(Map.class).getStatusCode().value()).isEqualTo(200);
        // Open to the scraper: never an auth refusal. (Spring Boot switches metric exporters off in tests, so the
        // endpoint itself answers 404 here and 200 in a running stack — the E2E suite covers the latter.)
        assertThat(http().get().uri("/actuator/prometheus").retrieve().toEntity(String.class).getStatusCode().value()).isIn(200, 404);

        ResponseEntity<Map> asAdmin = http().get().uri("/actuator/metrics")
                .header(HttpHeaders.AUTHORIZATION, adminSession().bearer()).retrieve().toEntity(Map.class);
        assertThat(asAdmin.getStatusCode().value()).isEqualTo(200);
    }

    @Test
    void configuredAdminEmailsGetTheAdminRole_andOnlyTheyReachAdminEndpoints() {
        Session admin = adminSession();
        ResponseEntity<Map> overview = http().get().uri("/api/v1/admin/analytics/overview")
                .header(HttpHeaders.AUTHORIZATION, admin.bearer()).retrieve().toEntity(Map.class);
        assertThat(overview.getStatusCode().value()).isEqualTo(200);
        assertThat(overview.getBody()).containsKeys("users", "onlineNow", "chatrooms", "roomMessages", "directMessages", "messagesLast24h", "messagesPerDay");
        assertThat(me(admin.bearer()).getBody()).containsEntry("role", "ADMIN");

        Session ordinary = register("Ordinary");
        ResponseEntity<Map> denied = http().get().uri("/api/v1/admin/analytics/overview")
                .header(HttpHeaders.AUTHORIZATION, ordinary.bearer()).retrieve().toEntity(Map.class);
        assertThat(denied.getStatusCode().value()).isEqualTo(403);
        assertThat(me(ordinary.bearer()).getBody()).containsEntry("role", "USER");
    }

    /** The list can change after accounts exist: an account that is USER in the database is promoted when it next signs in. */
    @Test
    @SuppressWarnings("unchecked")
    void anExistingAccountOnTheAdminListIsPromotedAtLogin() {
        Session admin = adminSession();
        assertThat(jdbc.sql("update users set role = 'USER' where id = :id").param("id", admin.id()).update()).isEqualTo(1);

        ResponseEntity<Map> login = http().post().uri("/api/v1/auth/login")
                .body(Map.of("email", ADMIN_EMAIL, "password", PASSWORD)).retrieve().toEntity(Map.class);
        assertThat(login.getStatusCode().value()).isEqualTo(200);
        assertThat((Map<String, Object>) login.getBody().get("user")).containsEntry("role", "ADMIN");
        assertThat(jdbc.sql("select role from users where id = :id").param("id", admin.id()).query(String.class).single()).isEqualTo("ADMIN");
        ResponseEntity<Map> overview = http().get().uri("/api/v1/admin/analytics/overview")
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + login.getBody().get("token")).retrieve().toEntity(Map.class);
        assertThat(overview.getStatusCode().value()).isEqualTo(200);
    }
}
