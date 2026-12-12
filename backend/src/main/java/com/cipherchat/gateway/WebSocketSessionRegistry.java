package com.cipherchat.gateway;

import java.io.IOException;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.event.EventListener;
import org.springframework.messaging.simp.SimpMessageHeaderAccessor;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.WebSocketHandlerDecorator;
import org.springframework.web.socket.handler.WebSocketHandlerDecoratorFactory;
import org.springframework.web.socket.messaging.SessionConnectedEvent;

import com.cipherchat.gateway.StompAuthInterceptor.StompPrincipal;

/**
 * The WebSocket sessions open on <em>this</em> JVM, by user and by the access token they
 * authenticated with. The raw session is captured by a handler decorator (the only place it
 * is handed out); its identity is attached once the STOMP CONNECT has been authenticated.
 * Needed because the simple broker offers no way to find or close a session after the fact.
 */
@Component
public class WebSocketSessionRegistry implements WebSocketHandlerDecoratorFactory {

    private static final Logger log = LoggerFactory.getLogger(WebSocketSessionRegistry.class);

    private record Tracked(WebSocketSession session, UUID userId, String jti) {
    }

    private final Map<String, Tracked> sessions = new ConcurrentHashMap<>();

    @Override
    public WebSocketHandler decorate(WebSocketHandler handler) {
        return new WebSocketHandlerDecorator(handler) {
            @Override
            public void afterConnectionEstablished(WebSocketSession session) throws Exception {
                sessions.put(session.getId(), new Tracked(session, null, null));
                super.afterConnectionEstablished(session);
            }

            @Override
            public void afterConnectionClosed(WebSocketSession session, CloseStatus status) throws Exception {
                sessions.remove(session.getId());
                super.afterConnectionClosed(session, status);
            }
        };
    }

    @EventListener
    public void onConnected(SessionConnectedEvent event) {
        String sessionId = SimpMessageHeaderAccessor.getSessionId(event.getMessage().getHeaders());
        if (sessionId != null && event.getUser() instanceof StompPrincipal p) {
            sessions.computeIfPresent(sessionId, (id, t) -> new Tracked(t.session(), p.user().id(), p.user().jti()));
        }
    }

    /** Close the user's local sessions — all of them, or only those opened with {@code jti} when given. */
    public int close(UUID userId, String jti) {
        int closed = 0;
        for (Tracked t : sessions.values()) {
            if (!userId.equals(t.userId()) || (jti != null && !Objects.equals(jti, t.jti()))) continue;
            try {
                t.session().close(CloseStatus.POLICY_VIOLATION);
                closed++;
            } catch (IOException | RuntimeException e) {
                log.debug("Closing session {} failed: {}", t.session().getId(), e.getMessage());
            }
        }
        return closed;
    }

    int size() {
        return sessions.size();
    }
}
