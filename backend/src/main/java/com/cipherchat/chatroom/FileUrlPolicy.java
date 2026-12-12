package com.cipherchat.chatroom;

import java.util.ArrayList;
import java.util.List;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * Which {@code fileUrl}s a room attachment may point at: only this deployment's own upload
 * origins. Anything else would let a message embed an arbitrary third-party URL that every
 * reader's client then fetches (tracking pixels, or content the upload pipeline never scanned).
 * The origins are derived from the storage configuration the same way the drivers build them.
 */
@Component
class FileUrlPolicy {

    private final List<String> prefixes = new ArrayList<>();

    FileUrlPolicy(@Value("${cipherchat.storage.local.public-base-url}") String localBaseUrl,
                  @Value("${cipherchat.storage.s3.public-base-url:}") String s3BaseUrl,
                  @Value("${cipherchat.storage.s3.bucket:}") String s3Bucket,
                  @Value("${cipherchat.storage.s3.region:us-east-1}") String s3Region,
                  @Value("${cipherchat.storage.s3.endpoint:}") String s3Endpoint) {
        add(localBaseUrl);
        if (!blank(s3BaseUrl)) {
            add(s3BaseUrl);
        } else if (!blank(s3Bucket)) {
            add(blank(s3Endpoint) ? "https://" + s3Bucket + ".s3." + s3Region + ".amazonaws.com"
                    : s3Endpoint.replaceAll("/+$", "") + "/" + s3Bucket);
        }
    }

    boolean allows(String fileUrl) {
        if (fileUrl == null) return false;
        for (String prefix : prefixes) {
            if (fileUrl.startsWith(prefix)) return true;
        }
        return false;
    }

    List<String> prefixes() {
        return List.copyOf(prefixes);
    }

    private void add(String baseUrl) {
        if (!blank(baseUrl)) prefixes.add(baseUrl.replaceAll("/+$", "") + "/");
    }

    private static boolean blank(String s) {
        return s == null || s.isBlank();
    }
}
