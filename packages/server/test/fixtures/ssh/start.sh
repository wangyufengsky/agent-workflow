set -eu
echo "aw:${TEST_PASSWORD:?}" | chpasswd
unset TEST_PASSWORD
ssh-keygen -q -t ed25519 -N '' -f /tmp/hostkey
mkdir -p /home/aw/.ssh
echo "${TEST_PUBLIC_KEY:-}" > /home/aw/.ssh/authorized_keys
chown -R aw:aw /home/aw/.ssh
printf "HostKey /tmp/hostkey\nPermitRootLogin no\nAllowUsers aw\nDisableForwarding yes\n" > /tmp/sshd_config
case "${TEST_SFTP:-yes}" in
  no) ;;
  direct) echo "Subsystem sftp internal-sftp -P posix-rename" >> /tmp/sshd_config ;;
  *) echo "Subsystem sftp internal-sftp" >> /tmp/sshd_config ;;
esac
mkdir -p "/home/aw/发布 ' 服务"
chown aw:aw "/home/aw/发布 ' 服务"
exec /usr/sbin/sshd -D -e -f /tmp/sshd_config
