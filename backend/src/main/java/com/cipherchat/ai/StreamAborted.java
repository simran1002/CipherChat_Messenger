package com.cipherchat.ai;

/**
 * The reader of a streamed answer went away (closed the tab, pressed stop). Not a failure of the
 * model server: generation is abandoned, nothing is retried and the circuit breaker ignores it.
 */
public class StreamAborted extends RuntimeException {

    public StreamAborted(Throwable cause) {
        super("The client stopped reading the stream.", cause);
    }
}
