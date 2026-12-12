package com.cipherchat.auth;

import java.io.IOException;
import java.util.List;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

import org.springframework.http.HttpStatus;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.authentication.WebAuthenticationDetailsSource;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import com.cipherchat.shared.security.AuthenticatedUser;

/**
 * Bearer-token authentication. Absent/invalid tokens simply leave the
 * context empty — the authorization rules in {@link SecurityConfig} then
 * produce the 401, so public endpoints stay reachable and protected ones
 * fail uniformly. A well-formed token that has been revoked is the one case
 * answered here directly: the client must learn it needs a refresh, not a login.
 *
 * <p>A personal access token is recognised on the tool endpoint and nowhere else, and yields a principal
 * whose only authority is that token's read-only scope — not a role. Presented to any other path it is
 * ignored, so it can never stand in for a session.
 */
@Component
public class JwtAuthenticationFilter extends OncePerRequestFilter {

    /** The one path a personal access token is accepted on. */
    static final String TOOL_ENDPOINT = "/mcp";

    private final JwtService jwt;
    private final TokenRevocations revocations;
    private final PersonalAccessTokens accessTokens;

    public JwtAuthenticationFilter(JwtService jwt, TokenRevocations revocations, PersonalAccessTokens accessTokens) {
        this.jwt = jwt;
        this.revocations = revocations;
        this.accessTokens = accessTokens;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String header = request.getHeader("Authorization");
        if (header != null && header.startsWith("Bearer " + PersonalAccessTokens.PREFIX)) {
            if (TOOL_ENDPOINT.equals(request.getServletPath())) {
                accessTokens.authenticate(header.substring(7).trim()).ifPresent(user -> {
                    var auth = new UsernamePasswordAuthenticationToken(
                            user, null, List.of(new SimpleGrantedAuthority("SCOPE_" + PersonalAccessTokens.SCOPE)));
                    auth.setDetails(new WebAuthenticationDetailsSource().buildDetails(request));
                    SecurityContextHolder.getContext().setAuthentication(auth);
                });
            }
        } else if (header != null && header.startsWith("Bearer ")) {
            AuthenticatedUser user = jwt.parseAccessToken(header.substring(7).trim()).orElse(null);
            if (user != null) {
                if (revocations.isRevoked(user)) {
                    SecurityConfig.problem(response, HttpStatus.UNAUTHORIZED, "token_revoked", "This session was signed out; refresh your token.");
                    return;
                }
                var auth = new UsernamePasswordAuthenticationToken(
                        user, null, List.of(new SimpleGrantedAuthority("ROLE_" + user.role())));
                auth.setDetails(new WebAuthenticationDetailsSource().buildDetails(request));
                SecurityContextHolder.getContext().setAuthentication(auth);
            }
        }
        chain.doFilter(request, response);
    }
}
