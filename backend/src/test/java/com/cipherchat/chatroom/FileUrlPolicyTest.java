package com.cipherchat.chatroom;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

class FileUrlPolicyTest {

    @Test
    void acceptsOnlyThisDeploymentsUploadOrigin() {
        FileUrlPolicy policy = new FileUrlPolicy("http://localhost:8080/", "", "", "us-east-1", "");

        assertThat(policy.allows("http://localhost:8080/uploads/abc.png")).isTrue();
        assertThat(policy.allows("https://evil.example/uploads/abc.png")).isFalse();
        assertThat(policy.allows("http://localhost:8080.evil.example/x.png")).as("prefix must end at the origin").isFalse();
        assertThat(policy.allows(null)).isFalse();
        assertThat(policy.allows("")).isFalse();
    }

    @Test
    void s3PublicBaseIsAccepted_whenConfigured() {
        FileUrlPolicy policy = new FileUrlPolicy("http://localhost:8080", "https://cdn.example.com/", "bucket", "eu-west-1", "");
        assertThat(policy.allows("https://cdn.example.com/uploads/x.bin")).isTrue();
        assertThat(policy.prefixes()).containsExactly("http://localhost:8080/", "https://cdn.example.com/");
    }

    @Test
    void s3OriginIsDerivedTheSameWayTheDriverBuildsIt() {
        FileUrlPolicy aws = new FileUrlPolicy("http://localhost:8080", "", "media", "eu-west-1", "");
        assertThat(aws.allows("https://media.s3.eu-west-1.amazonaws.com/uploads/x.bin")).isTrue();

        FileUrlPolicy minio = new FileUrlPolicy("http://localhost:8080", "", "media", "us-east-1", "http://minio:9000/");
        assertThat(minio.allows("http://minio:9000/media/uploads/x.bin")).isTrue();
        assertThat(minio.allows("http://minio:9000/other-bucket/x.bin")).isFalse();
    }
}
