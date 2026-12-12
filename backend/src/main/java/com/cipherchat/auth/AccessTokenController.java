package com.cipherchat.auth;

import java.util.List;
import java.util.Map;
import java.util.UUID;

import jakarta.servlet.http.HttpServletRequest;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.cipherchat.shared.api.ApiException;
import com.cipherchat.shared.events.AuditEvents.Audited;
import com.cipherchat.shared.events.AuditPublisher;
import com.cipherchat.shared.security.CurrentUser;

import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;

/**
 * Managing personal access tokens. These endpoints take a normal signed-in session: a token cannot be used
 * to list, mint or revoke tokens, because the security filter accepts tokens on the tool endpoint only.
 */
@RestController
@RequestMapping("/api/v1/auth/tokens")
@Tag(name = "Access tokens", description = "Read-only tokens for external agents that use the tool endpoint")
public class AccessTokenController {

    public record CreateRequest(String name, Integer expiresInDays) {
    }

    private final PersonalAccessTokens tokens;
    private final AuditPublisher audit;

    public AccessTokenController(PersonalAccessTokens tokens, AuditPublisher audit) {
        this.tokens = tokens;
        this.audit = audit;
    }

    @GetMapping
    @Operation(summary = "The caller's active tokens — never the secrets")
    public List<PersonalAccessTokens.TokenView> list() {
        return tokens.list(CurrentUser.id());
    }

    @PostMapping
    @Operation(summary = "Create a token; the secret is returned once and cannot be retrieved again")
    public ResponseEntity<PersonalAccessTokens.Created> create(@RequestBody(required = false) CreateRequest body, HttpServletRequest req) {
        UUID userId = CurrentUser.id();
        if (body == null) throw ApiException.badRequest("invalid_name", "Give the token a name of 1 to 60 characters.");
        PersonalAccessTokens.Created created = tokens.create(userId, body.name(), body.expiresInDays() == null ? 30 : body.expiresInDays());
        audit.publishDetached(Audited.of(userId, "user.access_token_created", "access_token", created.id(), Map.of("name", created.name()), req.getRemoteAddr()));
        return ResponseEntity.status(HttpStatus.CREATED).body(created);
    }

    @DeleteMapping("/{id}")
    @Operation(summary = "Revoke one token")
    public ResponseEntity<Void> revoke(@PathVariable UUID id, HttpServletRequest req) {
        UUID userId = CurrentUser.id();
        if (!tokens.revoke(userId, id)) throw ApiException.notFound("token_not_found", "No such token.");
        audit.publishDetached(Audited.of(userId, "user.access_token_revoked", "access_token", id.toString(), Map.of(), req.getRemoteAddr()));
        return ResponseEntity.noContent().build();
    }
}
