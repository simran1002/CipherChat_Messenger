package com.cipherchat.ai;

/**
 * The model server could not be reached, timed out, or answered with a server error. Worth one retry
 * and counted by the circuit breaker; callers outside this package only ever see the 503
 * {@code ai_unavailable} it is translated to.
 */
class UpstreamFailure extends RuntimeException {

    UpstreamFailure(String message, Throwable cause) {
        super(message, cause);
    }
}

/**
 * The model server refused this particular request (a 4xx: input too long for its context, a bad key).
 * Says nothing about the server's health, so it is neither retried nor counted by the circuit breaker.
 */
class RequestRejected extends UpstreamFailure {

    RequestRejected(String message) {
        super(message, null);
    }
}
