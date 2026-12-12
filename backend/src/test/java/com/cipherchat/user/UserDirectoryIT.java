package com.cipherchat.user;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.Test;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseEntity;

import com.cipherchat.AbstractIntegrationTest;

/**
 * The directory used to return every account with role, last-seen time and bio to any signed-in caller. It is now a
 * capped, searchable page of what the DM picker needs: id, name, email (how people are found) and avatar.
 */
class UserDirectoryIT extends AbstractIntegrationTest {

    @SuppressWarnings("unchecked")
    private List<Map<String, Object>> directory(Session caller, Map<String, ?> params) {
        ResponseEntity<List> res = http().get()
                .uri(b -> {
                    b.path("/api/v1/users");
                    params.forEach((k, v) -> b.queryParam(k, v));   // values are encoded, so "%" and "@" travel literally
                    return b.build();
                })
                .header(HttpHeaders.AUTHORIZATION, caller.bearer()).retrieve().toEntity(List.class);
        assertThat(res.getStatusCode().value()).isEqualTo(200);
        return res.getBody();
    }

    @Test
    void rowsCarryOnlyWhatTheDmPickerNeeds_andNeverAccountInternals() {
        Session caller = register("Dir Caller");
        Session other = register("Dir Other");

        List<Map<String, Object>> rows = directory(caller, Map.of("q", other.email().substring(0, 24)));
        assertThat(rows).hasSize(1);
        Map<String, Object> row = rows.getFirst();
        assertThat(row).containsEntry("id", other.id().toString()).containsEntry("name", "Dir Other").containsEntry("email", other.email())
                .containsKey("dp")
                .doesNotContainKeys("role", "lastSeen", "bio", "presenceStatus", "presenceNote", "isOnline", "passwordHash");
    }

    @Test
    void isPagedAndCapped_excludesTheCaller_andSearchesNameOrEmailPrefixCaseInsensitively() {
        Session caller = register("Dir Caller Two");
        Session amy = register("Dirzq Amy");
        register("Dirzq Bob");
        register("Dirzq Cid");

        assertThat(directory(caller, Map.of("limit", 2))).hasSize(2);
        assertThat(directory(caller, Map.of("limit", 500)).size()).isLessThanOrEqualTo(UserService.DIRECTORY_MAX_PAGE);
        assertThat(directory(caller, Map.of())).extracting(r -> r.get("id")).doesNotContain(caller.id().toString());

        assertThat(directory(caller, Map.of("q", "DIRZQ"))).extracting(r -> r.get("name")).containsExactly("Dirzq Amy", "Dirzq Bob", "Dirzq Cid");
        assertThat(directory(caller, Map.of("q", "dirzq", "limit", 2, "offset", 2))).extracting(r -> r.get("name")).containsExactly("Dirzq Cid");
        assertThat(directory(caller, Map.of("q", amy.email()))).extracting(r -> r.get("id")).containsExactly(amy.id().toString());
        // LIKE metacharacters are literal: "%" matches nobody rather than everybody.
        assertThat(directory(caller, Map.of("q", "%"))).isEmpty();
    }
}
