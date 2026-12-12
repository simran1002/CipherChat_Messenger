package com.cipherchat.auth;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;

import com.cipherchat.auth.AuthDtos.LoginResponse;
import com.cipherchat.shared.api.ApiException;
import com.cipherchat.shared.events.AuditEvents.Audited;
import com.cipherchat.shared.events.AuditPublisher;
import com.cipherchat.shared.events.SecurityEvents.AccessRevoked;
import com.cipherchat.shared.security.AuthenticatedUser;
import com.cipherchat.user.UserService;
import com.cipherchat.user.UserView;

/**
 * Orchestrates the auth flows. Every successful sign-in ends the same way:
 * a 15-minute access token in the body and a fresh refresh token in the
 * cookie. The password alone never yields a session for a 2FA account —
 * only a scoped pending token that {@link JwtService} refuses everywhere else.
 *
 * <p>Signing out is two-sided: the refresh token dies in the database and the
 * access token(s) die in {@link TokenRevocations}, otherwise a stateless token
 * would keep working for up to 15 minutes after a logout, password change or
 * theft response. An {@link AccessRevoked} event asks the gateway to close any
 * live sockets that were opened with the revoked token(s).
 *
 * <p>Security-relevant outcomes are published as audit events. Successes
 * join the transaction (no trace unless the action committed); failures are
 * published detached, because the exception that reports them also rolls
 * the transaction back.
 */
@Service
@Transactional
public class AuthService {

    private static final Logger log = LoggerFactory.getLogger(AuthService.class);

    private final UserService users;
    private final JwtService jwt;
    private final RefreshTokenService refreshTokens;
    private final RefreshCookie cookie;
    private final TwoFactorService twoFactor;
    private final AuditPublisher audit;
    private final TransactionTemplate tx;
    private final AuthThrottle throttle;
    private final TokenRevocations revocations;
    private final ApplicationEventPublisher events;
    private final PersonalAccessTokens accessTokens;
    private final Duration accessTokenTtl;

    public AuthService(UserService users, JwtService jwt, RefreshTokenService refreshTokens,
                       RefreshCookie cookie, TwoFactorService twoFactor, AuditPublisher audit,
                       PlatformTransactionManager txManager, AuthThrottle throttle,
                       TokenRevocations revocations, ApplicationEventPublisher events,
                       PersonalAccessTokens accessTokens, SecurityProperties props) {
        this.throttle = throttle;
        this.users = users;
        this.jwt = jwt;
        this.refreshTokens = refreshTokens;
        this.cookie = cookie;
        this.twoFactor = twoFactor;
        this.audit = audit;
        this.tx = new TransactionTemplate(txManager);
        this.revocations = revocations;
        this.events = events;
        this.accessTokens = accessTokens;
        this.accessTokenTtl = props.accessTokenTtl();
    }

    /**
     * register/login run the BCrypt work OUTSIDE a transaction (see UserService) and only then open
     * one short transaction for the audit event and the session row. The class-level
     * {@code @Transactional} would otherwise pin a pooled connection across the hash.
     */
    @Transactional(propagation = Propagation.NOT_SUPPORTED)
    public LoginResponse register(String name, String email, String password, HttpServletRequest req, HttpServletResponse res) {
        UserView user = users.register(name, email, password);
        log.info("User registered userId={}", user.id());
        String token = tx.execute(status -> {
            audit.publish(Audited.of(user.id(), "user.registered", "user", user.id().toString(), Map.of(), req.getRemoteAddr()));
            return startSession(user, req, res);
        });
        return LoginResponse.session("User [" + user.name() + "] registered successfully!", token, user);
    }

    @Transactional(propagation = Propagation.NOT_SUPPORTED)
    public LoginResponse login(String email, String password, HttpServletRequest req, HttpServletResponse res) {
        UserView user = users.authenticate(email, password).orElseThrow(() -> {
            audit.publishDetached(Audited.of(null, "user.login_failed", "user", null,
                    Map.of("email", email.toLowerCase()), req.getRemoteAddr()));
            return ApiException.unauthorized("bad_credentials", "Email and password did not match.");
        });
        if (twoFactor.isEnabled(user.id())) {
            // No cookie, no online flag — nothing about the account changes until the second factor.
            return LoginResponse.challenge(jwt.issueTwoFactorPendingToken(user.id()));
        }
        log.info("User logged in userId={}", user.id());
        String token = tx.execute(status -> {
            audit.publish(Audited.of(user.id(), "user.login", "user", user.id().toString(), Map.of("2fa", false), req.getRemoteAddr()));
            return startSession(user, req, res);
        });
        return LoginResponse.session("User logged in successfully!", token, user);
    }

    public LoginResponse completeTwoFactorLogin(String pendingToken, String code, HttpServletRequest req, HttpServletResponse res) {
        UUID userId = jwt.parseTwoFactorPendingToken(pendingToken)
                .orElseThrow(() -> ApiException.unauthorized("2fa_pending_invalid", "Sign-in expired — enter your password again."));
        // Budgeted per ACCOUNT: a 6-digit code must not be guessable by spreading attempts over many addresses.
        throttle.twoFactor(userId);
        TwoFactorService.VerifyResult result = twoFactor.verifyLogin(userId, code);
        if (!result.ok()) {
            audit.publishDetached(Audited.of(userId, "user.login_failed", "user", userId.toString(),
                    Map.of("stage", "2fa"), req.getRemoteAddr()));
            throw ApiException.unauthorized("2fa_bad_code", "That code didn't match.");
        }
        UserView user = users.require(userId);
        log.info("User logged in (2FA) userId={} backupCode={}", userId, result.usedBackupCode());
        audit.publish(Audited.of(userId, "user.login", "user", userId.toString(),
                Map.of("2fa", true, "backupCode", result.usedBackupCode()), req.getRemoteAddr()));
        String token = startSession(user, req, res);
        return result.usedBackupCode()
                ? LoginResponse.session("User logged in successfully!", token, user, result.backupCodesLeft())
                : LoginResponse.session("User logged in successfully!", token, user);
    }

    /** Rotate the refresh cookie; mint a new access token. 401 when the cookie is missing/expired/replayed. */
    public String refresh(HttpServletRequest req, HttpServletResponse res) {
        String raw = cookie.read(req).orElseThrow(() -> ApiException.unauthorized("refresh_invalid", "Refresh token invalid or expired."));
        RefreshTokenService.Rotation rotation = refreshTokens.rotate(raw, req.getRemoteAddr());
        UUID userId = rotation.userId();
        if (!rotation.ok()) {
            // A sibling tab that lost the race keeps its cookie: the winner's Set-Cookie already replaced it.
            if (rotation.outcome() != RefreshTokenService.Outcome.CONCURRENT) cookie.clear(res);
            boolean reuse = rotation.outcome() == RefreshTokenService.Outcome.REUSED;
            // The family is gone; the access tokens minted from it must not outlive it either.
            if (reuse && userId != null) revokeAllAccess(userId);
            audit.publishDetached(Audited.of(userId, reuse ? "user.refresh_reuse_detected" : "user.refresh_rejected", "user",
                    userId == null ? null : userId.toString(),
                    Map.of("outcome", rotation.outcome().name(), "sessionsRevoked", rotation.revokedSessions()), req.getRemoteAddr()));
            throw ApiException.unauthorized("refresh_invalid", "Refresh token invalid or expired.");
        }
        cookie.set(res, rotation.issued().rawToken());
        UserView user = users.require(userId);
        return jwt.issueAccessToken(principal(user));
    }

    /** {@code caller} is null when the request carried no (valid) access token; the cookie is still revoked. */
    public void logout(AuthenticatedUser caller, HttpServletRequest req, HttpServletResponse res) {
        cookie.read(req).ifPresent(refreshTokens::revoke);
        cookie.clear(res);
        if (caller != null) {
            if (caller.jti() != null) {
                Duration remaining = caller.issuedAt() == null ? accessTokenTtl
                        : Duration.between(Instant.now(), caller.issuedAt().plus(accessTokenTtl));
                revocations.revokeToken(caller.jti(), remaining);
                events.publishEvent(new AccessRevoked(caller.id(), caller.jti()));
            }
            audit.publish(Audited.of(caller.id(), "user.logout", "user", caller.id().toString(), Map.of(), req.getRemoteAddr()));
        }
    }

    /**
     * Changing the password signs out every OTHER device — the classic post-compromise step. Access tokens
     * cannot be revoked per device (another device's jti is unknown here), so every token issued so far is
     * revoked; the caller's own current token goes with them and its client silently refreshes.
     */
    public void changePassword(UUID userId, String current, String next, HttpServletRequest req) {
        users.changePassword(userId, current, next);
        int revoked = refreshTokens.revokeOthers(userId, cookie.read(req).orElse(null));
        revokeAllAccess(userId);
        accessTokens.revokeAll(userId);          // an agent's token is a credential like any other
        log.info("Password changed userId={} otherSessionsRevoked={}", userId, revoked);
        audit.publish(Audited.of(userId, "user.password_changed", "user", userId.toString(),
                Map.of("otherSessionsRevoked", revoked), req.getRemoteAddr()));
    }

    public List<RefreshTokenService.SessionView> sessions(UUID userId, HttpServletRequest req) {
        return refreshTokens.sessions(userId, cookie.read(req).orElse(null));
    }

    /** Same user-wide access revocation as {@link #changePassword}: the revoked device's jti is not known. */
    public boolean revokeSession(UUID userId, UUID sessionId, HttpServletRequest req) {
        boolean revoked = refreshTokens.revokeSession(userId, sessionId);
        if (revoked) {
            revokeAllAccess(userId);
            audit.publish(Audited.of(userId, "user.session_revoked", "session", sessionId.toString(), Map.of(), req.getRemoteAddr()));
        }
        return revoked;
    }

    public int revokeOtherSessions(UUID userId, HttpServletRequest req) {
        int n = refreshTokens.revokeOthers(userId, cookie.read(req).orElse(null));
        revokeAllAccess(userId);
        audit.publish(Audited.of(userId, "user.sessions_revoked", "user", userId.toString(), Map.of("count", n), req.getRemoteAddr()));
        return n;
    }

    private void revokeAllAccess(UUID userId) {
        revocations.revokeAllBefore(userId, Instant.now());
        events.publishEvent(new AccessRevoked(userId, null));
    }

    public List<String> enableTwoFactor(UUID userId, String code, HttpServletRequest req) {
        List<String> backupCodes = twoFactor.enable(userId, code);
        audit.publish(Audited.of(userId, "user.2fa_enabled", "user", userId.toString(), Map.of(), req.getRemoteAddr()));
        return backupCodes;
    }

    public void disableTwoFactor(UUID userId, String password, String code, HttpServletRequest req) {
        if (!users.verifyPassword(userId, password)) {
            audit.publishDetached(Audited.of(userId, "user.2fa_disable_failed", "user", userId.toString(), Map.of(), req.getRemoteAddr()));
            throw ApiException.unauthorized("bad_credentials", "Password is incorrect.");
        }
        twoFactor.disable(userId, code);
        audit.publish(Audited.of(userId, "user.2fa_disabled", "user", userId.toString(), Map.of(), req.getRemoteAddr()));
    }

    private String startSession(UserView user, HttpServletRequest req, HttpServletResponse res) {
        cookie.set(res, refreshTokens.issue(user.id(), req.getRemoteAddr()).rawToken());
        users.setOnline(user.id(), true);
        return jwt.issueAccessToken(principal(user));
    }

    static AuthenticatedUser principal(UserView user) {
        return new AuthenticatedUser(user.id(), user.email(), user.role().name());
    }
}
