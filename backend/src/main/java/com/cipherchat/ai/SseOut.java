package com.cipherchat.ai;

import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

import jakarta.servlet.http.HttpServletResponse;

import tools.jackson.databind.ObjectMapper;

/**
 * Writes server-sent events straight to the response, on the request thread.
 *
 * <p>No async dispatch and no emitter: requests run on virtual threads, so a handler that blocks while a
 * model generates costs a few kilobytes, and the security context, the correlation id and error handling all
 * stay exactly what they are for any other request. Each event is flushed as it is written; a failed write
 * means the reader is gone and surfaces as {@link StreamAborted}, which callers use to stop generating.
 *
 * <p>Opening the stream commits the response. Everything that can be refused with a proper problem document
 * (validation, access, rate limits, "not configured") must therefore happen before {@link #open}.
 */
final class SseOut {

    private final OutputStream out;
    private final ObjectMapper json;

    private SseOut(OutputStream out, ObjectMapper json) {
        this.out = out;
        this.json = json;
    }

    static SseOut open(HttpServletResponse response, ObjectMapper json) {
        response.setStatus(HttpServletResponse.SC_OK);
        response.setContentType("text/event-stream");
        response.setCharacterEncoding("UTF-8");
        response.setHeader("Cache-Control", "no-cache, no-store");
        response.setHeader("X-Accel-Buffering", "no");     // tells a reverse proxy in front of us not to buffer the stream
        try {
            OutputStream out = response.getOutputStream();
            out.flush();
            return new SseOut(out, json);
        } catch (IOException e) {
            throw new StreamAborted(e);
        }
    }

    /** One event: a name and a single-line JSON document. */
    void send(String event, Object data) {
        byte[] frame = ("event: " + event + "\ndata: " + json.writeValueAsString(data) + "\n\n").getBytes(StandardCharsets.UTF_8);
        try {
            out.write(frame);
            out.flush();
        } catch (IOException e) {
            throw new StreamAborted(e);
        }
    }
}
