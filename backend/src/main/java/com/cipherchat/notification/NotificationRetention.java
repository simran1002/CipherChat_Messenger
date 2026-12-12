package com.cipherchat.notification;

import java.time.Duration;
import java.time.Instant;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;

/**
 * Inbox retention. Read notifications are transient by nature (the toast was seen, the row only
 * backs the history list); unread ones are kept until the user sees them. Postgres has no TTL
 * index, so this sweeps hourly like the refresh-token sweep. The audit log is deliberately not
 * swept — it is append-only evidence.
 */
@Component
public class NotificationRetention {

    private static final Logger log = LoggerFactory.getLogger(NotificationRetention.class);
    static final Duration READ_RETENTION = Duration.ofDays(90);

    private final NotificationRepository notifications;

    NotificationRetention(NotificationRepository notifications) {
        this.notifications = notifications;
    }

    @Scheduled(fixedDelayString = "PT1H", initialDelayString = "PT10M")
    @Transactional
    public void sweep() {
        int n = notifications.deleteReadBefore(Instant.now().minus(READ_RETENTION));
        if (n > 0) log.info("Swept {} read notifications older than {} days", n, READ_RETENTION.toDays());
    }
}
