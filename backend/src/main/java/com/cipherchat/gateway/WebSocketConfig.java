package com.cipherchat.gateway;


import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.messaging.simp.config.ChannelRegistration;
import org.springframework.messaging.simp.config.MessageBrokerRegistry;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;
import org.springframework.web.socket.config.annotation.EnableWebSocketMessageBroker;
import org.springframework.web.socket.config.annotation.StompEndpointRegistry;
import org.springframework.web.socket.config.annotation.WebSocketMessageBrokerConfigurer;
import org.springframework.web.socket.config.annotation.WebSocketTransportRegistration;

/**
 * STOMP over a raw WebSocket at {@code /ws}.
 *
 * <ul>
 *   <li>{@code /app/**} — client → server frames handled by {@link StompController}.</li>
 *   <li>{@code /topic/rooms/{id}}, {@code /topic/dm/{id}}, {@code /topic/presence} — broadcasts.</li>
 *   <li>{@code /user/queue/**} — per-user deliveries (ACKs, DM notifications, mentions).</li>
 * </ul>
 *
 * <p>The simple in-memory broker is deliberate: a full STOMP relay (RabbitMQ,
 * ActiveMQ) would add a fourth stateful system for a job Redis pub/sub already
 * does — see {@link RedisFanout}. No SockJS fallback: modern browsers all
 * speak WebSocket, and a websocket-only client is what lets the load balancer
 * use least-connections instead of sticky sessions.
 */
@Configuration
@EnableWebSocketMessageBroker
public class WebSocketConfig implements WebSocketMessageBrokerConfigurer {

    private final StompAuthInterceptor authInterceptor;
    private final WebSocketSessionRegistry sessions;
    private final String[] allowedOrigins;

    public WebSocketConfig(StompAuthInterceptor authInterceptor, WebSocketSessionRegistry sessions,
                           @Value("${cipherchat.cors.allowed-origins}") String allowedOrigins) {
        this.authInterceptor = authInterceptor;
        this.sessions = sessions;
        this.allowedOrigins = com.cipherchat.shared.web.Origins.parse(allowedOrigins).toArray(String[]::new);
    }

    /**
     * Heartbeat scheduler as a bean so it is stopped on graceful shutdown. Not an autowire candidate: a
     * second {@code TaskScheduler} bean would otherwise make the {@code @Scheduled} resolution ambiguous
     * and silently move every scheduled job onto a fallback single thread.
     */
    @Bean(autowireCandidate = false)
    ThreadPoolTaskScheduler wsHeartbeatScheduler() {
        ThreadPoolTaskScheduler scheduler = new ThreadPoolTaskScheduler();
        scheduler.setPoolSize(1);
        scheduler.setThreadNamePrefix("ws-heartbeat-");
        return scheduler;
    }

    @Override
    public void registerStompEndpoints(StompEndpointRegistry registry) {
        registry.addEndpoint("/ws").setAllowedOriginPatterns(allowedOrigins);
    }

    @Override
    public void configureMessageBroker(MessageBrokerRegistry registry) {
        registry.enableSimpleBroker("/topic", "/queue")
                .setHeartbeatValue(new long[] {25_000, 25_000})
                .setTaskScheduler(wsHeartbeatScheduler());
        registry.setApplicationDestinationPrefixes("/app");
        registry.setUserDestinationPrefix("/user");
    }

    @Override
    public void configureClientInboundChannel(ChannelRegistration registration) {
        registration.interceptors(authInterceptor);
    }

    @Override
    public void configureWebSocketTransport(WebSocketTransportRegistration registry) {
        registry.setMessageSizeLimit(64 * 1024);        // an E2EE envelope with init block is < 2 KB
        registry.setSendBufferSizeLimit(512 * 1024);
        registry.setSendTimeLimit(10_000);
        registry.addDecoratorFactory(sessions);         // so revoked sessions can be found and closed
    }
}
