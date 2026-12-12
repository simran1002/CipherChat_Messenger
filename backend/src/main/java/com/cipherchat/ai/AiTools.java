package com.cipherchat.ai;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.springframework.stereotype.Component;

import com.cipherchat.ai.RoomIntelligence.Source;
import com.cipherchat.chatroom.ChatroomDtos.MessageView;
import com.cipherchat.chatroom.ChatroomDtos.RoomView;
import com.cipherchat.chatroom.ChatroomService;
import com.cipherchat.chatroom.MessageService;
import com.cipherchat.shared.api.ApiException;

import io.micrometer.core.instrument.MeterRegistry;

import tools.jackson.databind.JsonNode;

/**
 * The tools a model may call, used both by the built-in assistant and by external agents through the
 * tool endpoint. One definition, two front doors.
 *
 * <p>Every tool is <b>read-only</b> and runs <b>as the calling user</b>: it goes through the same chatroom
 * services the app's own screens use, so a tool can return exactly what that user could see by clicking —
 * no more. There is deliberately no tool that sends, edits, deletes or changes membership: a model that
 * has been talked into something by text inside a message has nothing to do it with. Direct messages are
 * end-to-end encrypted and are not reachable from here at all.
 *
 * <p>Arguments come from a model and are treated as untrusted input: validated, bounded, and answered
 * with an error result the model can read rather than an exception.
 */
@Component
public class AiTools {

    /** {@code schema} is the JSON schema of the arguments. */
    public record Spec(String name, String description, Map<String, Object> schema) {
    }

    /**
     * @param payload what the model (or agent) receives, serialised as JSON
     * @param sources the messages in the payload, numbered, so an answer can cite them
     * @param summary a few words for a progress line, e.g. "3 results"
     */
    public record Outcome(Object payload, List<Source> sources, String summary, boolean error) {

        static Outcome failure(String message) {
            return new Outcome(Map.of("error", message), List.of(), message, true);
        }
    }

    private static final Map<String, Object> NO_ARGUMENTS = Map.of("type", "object", "properties", Map.of());

    private static final List<Spec> SPECS = List.of(
            new Spec("list_rooms", "List the chat rooms the user can read, with how many unread messages each has.", NO_ARGUMENTS),
            new Spec("search_messages",
                    "Search the messages of the rooms the user can read, by keywords and by meaning. Returns the best matching messages.",
                    Map.of("type", "object",
                            "properties", Map.of(
                                    "query", Map.of("type", "string", "description", "What to look for, in plain words."),
                                    "roomId", Map.of("type", "string", "description", "Optional. Leave it out to search every room. To search one room, its id from list_rooms."),
                                    "limit", Map.of("type", "integer", "description", "How many messages to return, 1 to 10. Default 6.")),
                            "required", List.of("query"))),
            new Spec("recent_messages", "Read the latest messages of one room, oldest first.",
                    Map.of("type", "object",
                            "properties", Map.of(
                                    "roomId", Map.of("type", "string", "description", "The room's id, from list_rooms."),
                                    "limit", Map.of("type", "integer", "description", "How many messages, 1 to 30. Default 15.")),
                            "required", List.of("roomId"))),
            new Spec("unread_overview", "Which rooms have messages the user has not read yet, and how many.", NO_ARGUMENTS));

    private final ChatroomService rooms;
    private final MessageService messages;
    private final RoomIntelligence intelligence;
    private final MeterRegistry meters;

    public AiTools(ChatroomService rooms, MessageService messages, RoomIntelligence intelligence, MeterRegistry meters) {
        this.rooms = rooms;
        this.messages = messages;
        this.intelligence = intelligence;
        this.meters = meters;
    }

    public List<Spec> specs() {
        return SPECS;
    }

    /**
     * Runs one tool for {@code userId}. Sources in the outcome are numbered from {@code firstRef}. Never throws
     * for bad arguments or an unknown tool: the outcome carries an error the caller passes back to the model.
     */
    public Outcome call(UUID userId, String name, JsonNode args, int firstRef) {
        Outcome outcome;
        try {
            outcome = switch (name == null ? "" : name) {
                case "list_rooms" -> listRooms(userId);
                case "search_messages" -> search(userId, args, firstRef);
                case "recent_messages" -> recent(userId, args, firstRef);
                case "unread_overview" -> unread(userId);
                default -> Outcome.failure("Unknown tool \"" + name + "\". Available: list_rooms, search_messages, recent_messages, unread_overview.");
            };
        } catch (ApiException e) {
            // Access denied, room not found, embeddings down: the model gets a sentence it can act on.
            outcome = Outcome.failure(e.getMessage());
        }
        meters.counter("cipherchat.ai.tool.calls", "tool", SPECS.stream().anyMatch(s -> s.name().equals(name)) ? name : "unknown",
                "outcome", outcome.error() ? "error" : "ok").increment();
        return outcome;
    }

    /** One line for a prompt: the rooms the user belongs to with their unread counts, busiest first, and how many more they can read. */
    String roomsLine(UUID userId) {
        List<RoomView> all = rooms.listFor(userId);
        List<RoomView> mine = all.stream().filter(r -> r.myRole() != null)
                .sorted(java.util.Comparator.comparingLong(RoomView::unreadCount).reversed()).toList();
        StringBuilder line = new StringBuilder();
        if (mine.isEmpty()) {
            line.append("The user is not a member of any room yet.");
        } else {
            line.append("Rooms the user is a member of: ");
            for (int i = 0; i < Math.min(mine.size(), 12); i++) {
                if (i > 0) line.append(", ");
                line.append(RoomIntelligence.oneLine(mine.get(i).name())).append(" (").append(mine.get(i).unreadCount()).append(" unread)");
            }
            line.append(mine.size() > 12 ? ", and " + (mine.size() - 12) + " more." : ".");
        }
        int others = all.size() - mine.size();
        if (others > 0) line.append(" The user can also read ").append(others).append(others == 1 ? " other public room." : " other public rooms.");
        return line.toString();
    }

    private Outcome listRooms(UUID userId) {
        List<Map<String, Object>> out = new ArrayList<>();
        for (RoomView r : rooms.listFor(userId)) {
            if (out.size() == 50) break;
            out.add(Map.of("id", r.id(), "name", r.name(), "private", r.isPrivate(), "members", r.memberCount(), "unread", r.unreadCount()));
        }
        return new Outcome(Map.of("rooms", out), List.of(), out.size() + (out.size() == 1 ? " room" : " rooms"), false);
    }

    private Outcome unread(UUID userId) {
        List<Map<String, Object>> out = new ArrayList<>();
        long total = 0;
        for (RoomView r : rooms.listFor(userId)) {
            if (r.unreadCount() == 0) continue;
            total += r.unreadCount();
            if (out.size() < 50) out.add(Map.of("roomId", r.id(), "room", r.name(), "unread", r.unreadCount()));
        }
        return new Outcome(Map.of("rooms", out, "totalUnread", total), List.of(), total + " unread", false);
    }

    private Outcome search(UUID userId, JsonNode args, int firstRef) {
        String query = text(args, "query");
        if (query == null || query.length() < 2) return Outcome.failure("search_messages needs a \"query\" of at least two characters.");
        Map<UUID, String> scope = rooms.readableRooms(userId);
        String roomArg = text(args, "roomId");
        String note = null;
        if (roomArg != null) {
            UUID roomId = room(roomArg, scope);
            if (roomId != null) {
                scope = Map.of(roomId, scope.get(roomId));
            } else {
                // Models make room ids up. Refusing would end the search on a detail the user never asked for;
                // searching everything the user can read answers the question and reveals nothing more.
                note = "That roomId is not a room the user can read, so every readable room was searched instead.";
            }
        }
        List<Source> sources = intelligence.retrieve(userId, RoomIntelligence.clip(query, 300), scope, bounded(args, "limit", 6, 10), firstRef);
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("messages", sources.stream().map(AiTools::describe).toList());
        if (note != null) payload.put("note", note);
        return new Outcome(payload, sources, sources.size() + (sources.size() == 1 ? " result" : " results"), false);
    }

    private Outcome recent(UUID userId, JsonNode args, int firstRef) {
        UUID roomId = room(text(args, "roomId"), rooms.readableRooms(userId));
        if (roomId == null) return Outcome.failure("recent_messages needs the \"roomId\" of a room the user can read. Call list_rooms for the ids.");
        String roomName = rooms.assertAccess(roomId, userId).getName();
        List<Source> sources = new ArrayList<>();
        int ref = firstRef;
        for (MessageView v : messages.history(roomId, userId, null, bounded(args, "limit", 15, 30)).messages()) {
            if (RoomIntelligence.isText(v)) sources.add(RoomIntelligence.source(ref++, v, roomName));
        }
        return new Outcome(Map.of("room", roomName, "messages", sources.stream().map(AiTools::describe).toList()), sources,
                sources.size() + (sources.size() == 1 ? " message" : " messages"), false);
    }

    /** What a model sees of a message: enough to answer and cite, with ids so an agent can follow up. */
    private static Map<String, Object> describe(Source s) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ref", s.ref());
        m.put("room", s.roomName());
        m.put("sender", s.sender());
        m.put("at", s.createdAt().toString());
        m.put("text", s.snippet());
        m.put("roomId", s.roomId());
        m.put("messageId", s.messageId());
        m.put("sequenceNumber", s.sequenceNumber());
        return m;
    }

    // ── argument handling ────────────────────────────────────────────────────

    private static String text(JsonNode args, String field) {
        JsonNode n = args == null ? null : args.get(field);
        if (n == null || n.isNull()) return null;
        String s = (n.isString() ? n.asString() : n.toString()).strip();
        return s.isEmpty() ? null : s;
    }

    /** Models send numbers as numbers, as strings, or not at all. */
    private static int bounded(JsonNode args, String field, int fallback, int max) {
        JsonNode n = args == null ? null : args.get(field);
        int value = fallback;
        if (n != null && n.isNumber()) {
            value = n.asInt(fallback);
        } else if (n != null && n.isString()) {
            try {
                value = Integer.parseInt(n.asString().strip());
            } catch (NumberFormatException e) {
                value = fallback;
            }
        }
        return Math.min(Math.max(value, 1), max);
    }

    /** A readable room from what a model sent: its id, or failing that its exact name when only one room has it. */
    private static UUID room(String arg, Map<UUID, String> readable) {
        if (arg == null) return null;
        UUID id = uuid(arg);
        if (id != null) return readable.containsKey(id) ? id : null;
        List<UUID> byName = readable.entrySet().stream().filter(e -> e.getValue() != null && e.getValue().equalsIgnoreCase(arg))
                .map(Map.Entry::getKey).toList();
        return byName.size() == 1 ? byName.getFirst() : null;
    }

    private static UUID uuid(String s) {
        if (s == null) return null;
        try {
            return UUID.fromString(s);
        } catch (IllegalArgumentException e) {
            return null;
        }
    }
}
