package com.cipherchat.chatroom;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.simple.JdbcClient;

import com.cipherchat.AbstractIntegrationTest;

/** The exactly-once contract over the real stack: Redis dedup + sequence, Postgres unique backstops. */
class MessagingIT extends AbstractIntegrationTest {

    @Autowired
    JdbcClient jdbc;

    @SuppressWarnings("unchecked")
    private String createRoom(Session owner, String name, boolean isPrivate) {
        ResponseEntity<Map> res = http().post().uri("/api/v1/chatrooms")
                .header(HttpHeaders.AUTHORIZATION, owner.bearer())
                .body(Map.of("name", name, "isPrivate", isPrivate)).retrieve().toEntity(Map.class);
        assertThat(res.getStatusCode().value()).isEqualTo(201);
        return (String) res.getBody().get("id");
    }

    private ResponseEntity<Map> send(Session who, String roomId, String text, UUID clientId) {
        Map<String, Object> body = clientId == null
                ? Map.of("message", text)
                : Map.of("message", text, "clientMessageId", clientId.toString());
        return http().post().uri("/api/v1/chatrooms/{id}/messages", roomId)
                .header(HttpHeaders.AUTHORIZATION, who.bearer()).body(body).retrieve().toEntity(Map.class);
    }

    @Test
    void retriesWithTheSameClientIdAreAbsorbed_andSequencesAreGapless() {
        Session alice = register("Alice");
        String room = createRoom(alice, "seq-" + UUID.randomUUID().toString().substring(0, 8), false);
        UUID clientId = UUID.randomUUID();

        ResponseEntity<Map> first = send(alice, room, "hello", clientId);
        assertThat(first.getStatusCode().value()).isEqualTo(201);
        assertThat(first.getBody()).containsEntry("duplicate", false).containsEntry("sequenceNumber", 1);
        String messageId = (String) first.getBody().get("messageId");

        ResponseEntity<Map> retry = send(alice, room, "hello", clientId);
        assertThat(retry.getStatusCode().value()).isEqualTo(201);
        assertThat(retry.getBody()).containsEntry("duplicate", true).containsEntry("messageId", messageId)
                .containsEntry("sequenceNumber", 1);

        ResponseEntity<Map> second = send(alice, room, "world", UUID.randomUUID());
        assertThat(second.getBody()).containsEntry("sequenceNumber", 2);

        ResponseEntity<Map> history = http().get().uri("/api/v1/chatrooms/{id}/messages", room)
                .header(HttpHeaders.AUTHORIZATION, alice.bearer()).retrieve().toEntity(Map.class);
        List<Map<String, Object>> messages = (List<Map<String, Object>>) history.getBody().get("messages");
        assertThat(messages).extracting(m -> m.get("message")).containsExactly("hello", "world");
        assertThat(messages).extracting(m -> m.get("sequenceNumber")).containsExactly(1, 2);
    }

    /**
     * The idempotency key is scoped to the room. It used to be unique across the whole table, so a client id that
     * collided with one used in ANY other room failed the insert, and the duplicate lookup could answer with that
     * other room's message — content and sequence number — to someone who was never a member of it.
     */
    @Test
    void theSameClientIdInAnotherRoomIsAnIndependentMessage_neverTheOtherRoomsContent() {
        Session alice = register("Alice Scoped");
        Session bob = register("Bob Scoped");
        String aliceRoom = createRoom(alice, "private-a-" + UUID.randomUUID().toString().substring(0, 8), true);
        String bobRoom = createRoom(bob, "private-b-" + UUID.randomUUID().toString().substring(0, 8), true);
        UUID sharedClientId = UUID.randomUUID();

        ResponseEntity<Map> secret = send(alice, aliceRoom, "alice's confidential note", sharedClientId);
        assertThat(secret.getStatusCode().value()).isEqualTo(201);

        // Bob (not a member of Alice's room) reuses the very same client id in HIS room.
        ResponseEntity<Map> bobs = send(bob, bobRoom, "bob's own message", sharedClientId);
        assertThat(bobs.getStatusCode().value()).isEqualTo(201);
        assertThat(bobs.getBody()).containsEntry("duplicate", false).containsEntry("sequenceNumber", 1);
        assertThat(bobs.getBody().get("messageId")).isNotEqualTo(secret.getBody().get("messageId"));
        assertThat(bobs.getBody().toString()).doesNotContain("confidential");

        // Each room holds exactly its own message.
        assertThat(messagesOf(alice, aliceRoom)).containsExactly("alice's confidential note");
        assertThat(messagesOf(bob, bobRoom)).containsExactly("bob's own message");
    }

    @Test
    void oneUserReusingAClientIdAcrossTwoRoomsStoresBoth() {
        Session alice = register("Alice Twice");
        String roomA = createRoom(alice, "twice-a-" + UUID.randomUUID().toString().substring(0, 8), false);
        String roomB = createRoom(alice, "twice-b-" + UUID.randomUUID().toString().substring(0, 8), false);
        UUID clientId = UUID.randomUUID();

        assertThat(send(alice, roomA, "in A", clientId).getBody()).containsEntry("duplicate", false);
        ResponseEntity<Map> inB = send(alice, roomB, "in B", clientId);
        assertThat(inB.getStatusCode().value()).isEqualTo(201);
        assertThat(inB.getBody()).containsEntry("duplicate", false);
        assertThat(messagesOf(alice, roomB)).containsExactly("in B");

        // ...while a genuine retry INSIDE one room is still absorbed.
        assertThat(send(alice, roomA, "in A", clientId).getBody()).containsEntry("duplicate", true);
    }

    @SuppressWarnings("unchecked")
    private List<String> messagesOf(Session who, String roomId) {
        ResponseEntity<Map> history = http().get().uri("/api/v1/chatrooms/{id}/messages", roomId)
                .header(HttpHeaders.AUTHORIZATION, who.bearer()).retrieve().toEntity(Map.class);
        return ((List<Map<String, Object>>) history.getBody().get("messages")).stream().map(m -> (String) m.get("message")).toList();
    }

    @Test
    void privateRoomsAreInvisibleToNonMembers_publicRoomsAreJoinable() {
        Session owner = register("Owner");
        Session outsider = register("Outsider");
        String secret = createRoom(owner, "secret-" + UUID.randomUUID().toString().substring(0, 8), true);
        String open = createRoom(owner, "open-" + UUID.randomUUID().toString().substring(0, 8), false);

        ResponseEntity<Map> denied = http().get().uri("/api/v1/chatrooms/{id}/messages", secret)
                .header(HttpHeaders.AUTHORIZATION, outsider.bearer()).retrieve().toEntity(Map.class);
        assertThat(denied.getStatusCode().value()).isEqualTo(403);

        ResponseEntity<Map> sendDenied = send(outsider, secret, "let me in", null);
        assertThat(sendDenied.getStatusCode().value()).isEqualTo(403);

        ResponseEntity<Map> join = http().post().uri("/api/v1/chatrooms/{id}/join", open)
                .header(HttpHeaders.AUTHORIZATION, outsider.bearer()).retrieve().toEntity(Map.class);
        assertThat(join.getStatusCode().value()).isEqualTo(200);
        assertThat(send(outsider, open, "hi all", null).getStatusCode().value()).isEqualTo(201);
    }

    @Test
    void unreadCountFollowsTheReadWatermark() {
        Session owner = register("Reader");
        Session member = register("Member");
        String room = createRoom(owner, "unread-" + UUID.randomUUID().toString().substring(0, 8), false);
        http().post().uri("/api/v1/chatrooms/{id}/join", room)
                .header(HttpHeaders.AUTHORIZATION, member.bearer()).retrieve().toBodilessEntity();
        send(owner, room, "one", null);
        send(owner, room, "two", null);

        assertThat(unread(member, room)).isEqualTo(2);
        http().post().uri("/api/v1/chatrooms/{id}/read", room)
                .header(HttpHeaders.AUTHORIZATION, member.bearer()).retrieve().toBodilessEntity();
        assertThat(unread(member, room)).isZero();
        // Reading again touches nothing: receipts are only written above the previous watermark.
        long receipts = receiptRows(member);
        assertThat(receipts).isEqualTo(2);
        http().post().uri("/api/v1/chatrooms/{id}/read", room)
                .header(HttpHeaders.AUTHORIZATION, member.bearer()).retrieve().toBodilessEntity();
        assertThat(receiptRows(member)).isEqualTo(receipts);
        send(owner, room, "three", null);
        assertThat(unread(member, room)).isEqualTo(1);
        http().post().uri("/api/v1/chatrooms/{id}/read", room)
                .header(HttpHeaders.AUTHORIZATION, member.bearer()).retrieve().toBodilessEntity();
        assertThat(receiptRows(member)).isEqualTo(3);
    }

    private long receiptRows(Session who) {
        return jdbc.sql("select count(*) from message_status where user_id = :u and read_at is not null").param("u", who.id()).query(Long.class).single();
    }

    @SuppressWarnings("unchecked")
    private long unread(Session who, String roomId) {
        ResponseEntity<List> rooms = http().get().uri("/api/v1/chatrooms")
                .header(HttpHeaders.AUTHORIZATION, who.bearer()).retrieve().toEntity(List.class);
        return ((List<Map<String, Object>>) rooms.getBody()).stream()
                .filter(r -> roomId.equals(r.get("id")))
                .map(r -> ((Number) r.get("unreadCount")).longValue()).findFirst().orElseThrow();
    }

    @Test
    void onlyTheAuthorCanEditOrDelete() {
        Session author = register("Author");
        Session other = register("Other");
        String room = createRoom(author, "own-" + UUID.randomUUID().toString().substring(0, 8), false);
        http().post().uri("/api/v1/chatrooms/{id}/join", room)
                .header(HttpHeaders.AUTHORIZATION, other.bearer()).retrieve().toBodilessEntity();
        String messageId = (String) send(author, room, "mine", null).getBody().get("messageId");

        ResponseEntity<Map> denied = http().put().uri("/api/v1/chatrooms/messages/{id}", messageId)
                .header(HttpHeaders.AUTHORIZATION, other.bearer()).body(Map.of("message", "hijacked"))
                .retrieve().toEntity(Map.class);
        assertThat(denied.getStatusCode().value()).isEqualTo(403);

        ResponseEntity<Map> ok = http().put().uri("/api/v1/chatrooms/messages/{id}", messageId)
                .header(HttpHeaders.AUTHORIZATION, author.bearer()).body(Map.of("message", "edited"))
                .retrieve().toEntity(Map.class);
        assertThat(ok.getStatusCode().value()).isEqualTo(200);
        assertThat(ok.getBody()).containsEntry("message", "edited").containsEntry("edited", true);
    }

    /** A mention of someone outside the room would reach the notification consumer as a dangling id; it is dropped at send time. */
    @Test
    @SuppressWarnings("unchecked")
    void mentionsOfNonMembersAreDropped() {
        Session alice = register("Mention Alice");
        Session bob = register("Mention Bob");
        Session stranger = register("Mention Stranger");
        String room = createRoom(alice, "mention-" + UUID.randomUUID().toString().substring(0, 8), false);
        http().post().uri("/api/v1/chatrooms/{id}/join", room)
                .header(HttpHeaders.AUTHORIZATION, bob.bearer()).retrieve().toBodilessEntity();

        ResponseEntity<Map> sent = http().post().uri("/api/v1/chatrooms/{id}/messages", room)
                .header(HttpHeaders.AUTHORIZATION, alice.bearer())
                .body(Map.of("message", "hey both", "mentions", List.of(bob.id().toString(), stranger.id().toString(), UUID.randomUUID().toString())))
                .retrieve().toEntity(Map.class);
        assertThat(sent.getStatusCode().value()).isEqualTo(201);
        Map<String, Object> message = (Map<String, Object>) sent.getBody().get("message");
        assertThat((List<String>) message.get("mentions")).containsExactly(bob.id().toString());
    }

    @Test
    void onlyMembersCanPin_readingAPublicRoomIsNotEnough() {
        Session owner = register("Pin Owner");
        Session visitor = register("Pin Visitor");
        String room = createRoom(owner, "pin-" + UUID.randomUUID().toString().substring(0, 8), false);
        String messageId = (String) send(owner, room, "pin me", null).getBody().get("messageId");

        // The visitor can read the public room (history is 200) but has never joined it.
        assertThat(http().get().uri("/api/v1/chatrooms/{id}/messages", room)
                .header(HttpHeaders.AUTHORIZATION, visitor.bearer()).retrieve().toEntity(Map.class).getStatusCode().value()).isEqualTo(200);
        ResponseEntity<Map> denied = http().post().uri("/api/v1/chatrooms/messages/{id}/pin", messageId)
                .header(HttpHeaders.AUTHORIZATION, visitor.bearer()).retrieve().toEntity(Map.class);
        assertThat(denied.getStatusCode().value()).isEqualTo(403);
        assertThat(denied.getBody()).containsEntry("code", "not_member");

        ResponseEntity<Map> pinned = http().post().uri("/api/v1/chatrooms/messages/{id}/pin", messageId)
                .header(HttpHeaders.AUTHORIZATION, owner.bearer()).retrieve().toEntity(Map.class);
        assertThat(pinned.getStatusCode().value()).isEqualTo(200);
        assertThat(pinned.getBody()).containsEntry("pinned", true);
    }

    @Test
    void deliveryReceiptsRequireAccessToTheMessagesRoom() {
        Session owner = register("Receipt Owner");
        Session outsider = register("Receipt Outsider");
        String secret = createRoom(owner, "receipt-" + UUID.randomUUID().toString().substring(0, 8), true);
        String messageId = (String) send(owner, secret, "members only", null).getBody().get("messageId");

        ResponseEntity<Map> denied = http().post().uri("/api/v1/chatrooms/messages/{id}/delivered", messageId)
                .header(HttpHeaders.AUTHORIZATION, outsider.bearer()).retrieve().toEntity(Map.class);
        assertThat(denied.getStatusCode().value()).isEqualTo(403);
        assertThat(jdbc.sql("select count(*) from message_status where message_id = :m and user_id = :u")
                .param("m", Long.parseLong(messageId)).param("u", outsider.id()).query(Long.class).single()).isZero();
    }

    @Test
    void replyingToAMissingOrForeignMessageIsA400_notAForeignKeyFailure() {
        Session alice = register("Reply Alice");
        String roomA = createRoom(alice, "reply-a-" + UUID.randomUUID().toString().substring(0, 8), false);
        String roomB = createRoom(alice, "reply-b-" + UUID.randomUUID().toString().substring(0, 8), false);
        String inB = (String) send(alice, roomB, "in b", null).getBody().get("messageId");

        ResponseEntity<Map> missing = http().post().uri("/api/v1/chatrooms/{id}/messages", roomA)
                .header(HttpHeaders.AUTHORIZATION, alice.bearer())
                .body(Map.of("message", "re: nothing", "replyTo", Map.of("messageId", "999999999", "preview", "?")))
                .retrieve().toEntity(Map.class);
        assertThat(missing.getStatusCode().value()).isEqualTo(400);
        assertThat(missing.getBody()).containsEntry("code", "invalid_reply");

        ResponseEntity<Map> crossRoom = http().post().uri("/api/v1/chatrooms/{id}/messages", roomA)
                .header(HttpHeaders.AUTHORIZATION, alice.bearer())
                .body(Map.of("message", "re: other room", "replyTo", Map.of("messageId", inB)))
                .retrieve().toEntity(Map.class);
        assertThat(crossRoom.getStatusCode().value()).isEqualTo(400);
        assertThat(crossRoom.getBody()).containsEntry("code", "invalid_reply");

        ResponseEntity<Map> ok = http().post().uri("/api/v1/chatrooms/{id}/messages", roomB)
                .header(HttpHeaders.AUTHORIZATION, alice.bearer())
                .body(Map.of("message", "re: in b", "replyTo", Map.of("messageId", inB, "preview", "in b")))
                .retrieve().toEntity(Map.class);
        assertThat(ok.getStatusCode().value()).isEqualTo(201);
    }

    @Test
    void fileMessagesMustPointAtThisServersUploads() {
        Session alice = register("File Alice");
        String room = createRoom(alice, "file-" + UUID.randomUUID().toString().substring(0, 8), false);

        ResponseEntity<Map> foreign = sendFile(alice, room, Map.of("type", "image", "fileUrl", "https://evil.example/tracker.png", "fileName", "x.png"));
        assertThat(foreign.getStatusCode().value()).isEqualTo(400);
        assertThat(foreign.getBody()).containsEntry("code", "invalid_file_url");

        ResponseEntity<Map> missing = sendFile(alice, room, Map.of("type", "file", "fileName", "x.pdf"));
        assertThat(missing.getStatusCode().value()).isEqualTo(400);
        assertThat(missing.getBody()).containsEntry("code", "invalid_file_url");

        // The configured public base in tests is the default http://localhost:8080.
        ResponseEntity<Map> ok = sendFile(alice, room, Map.of("type", "image", "fileUrl", "http://localhost:8080/uploads/abc.png", "fileName", "abc.png"));
        assertThat(ok.getStatusCode().value()).isEqualTo(201);

        // A location message carries no file and needs no URL.
        ResponseEntity<Map> location = sendFile(alice, room, Map.of("type", "location", "lat", 51.5, "lng", -0.12));
        assertThat(location.getStatusCode().value()).isEqualTo(201);
    }

    private ResponseEntity<Map> sendFile(Session who, String roomId, Map<String, Object> body) {
        return http().post().uri("/api/v1/chatrooms/{id}/messages/file", roomId)
                .header(HttpHeaders.AUTHORIZATION, who.bearer()).body(body).retrieve().toEntity(Map.class);
    }
}
