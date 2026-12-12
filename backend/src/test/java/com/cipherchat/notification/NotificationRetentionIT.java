package com.cipherchat.notification;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.simple.JdbcClient;

import com.cipherchat.AbstractIntegrationTest;

/** The hourly sweep removes read notifications past the retention window and nothing else. */
class NotificationRetentionIT extends AbstractIntegrationTest {

    @Autowired
    NotificationRetention retention;

    @Autowired
    JdbcClient jdbc;

    private void insert(UUID userId, String type, boolean read, String ageSql) {
        jdbc.sql("insert into notifications (user_id, type, payload, read, created_at) values (:u, :t, '{}'::jsonb, :r, now() - " + ageSql + ")")
                .param("u", userId).param("t", type).param("r", read).update();
    }

    @Test
    void sweepsOnlyReadRowsOlderThanNinetyDays() {
        Session s = register("Retention");
        insert(s.id(), "old-read", true, "interval '100 days'");
        insert(s.id(), "old-unread", false, "interval '100 days'");
        insert(s.id(), "recent-read", true, "interval '1 day'");

        retention.sweep();

        List<String> left = jdbc.sql("select type from notifications where user_id = :u order by type").param("u", s.id()).query(String.class).list();
        assertThat(left).containsExactly("old-unread", "recent-read");
    }
}
