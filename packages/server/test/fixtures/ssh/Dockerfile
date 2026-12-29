FROM alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2
RUN apk add --no-cache openssh-server openssh-sftp-server openssh-keygen bash && adduser -D -s /bin/bash aw
COPY start.sh /opt/test-sshd
ENTRYPOINT ["/bin/sh","/opt/test-sshd"]
