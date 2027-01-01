#!/bin/sh
set -eu

INSTANCE="${ARTEMIS_INSTANCE:-/var/lib/artemis/broker}"
LOGIN="${ARTEMIS_ADMIN_LOGIN:-admin}"
PASSWORD="${ARTEMIS_ADMIN_PASSWORD:-admin}"
ROLE="${ARTEMIS_ADMIN_ROLE:-amq}"

# Keep the broker credentials in sync with the container environment.
cat > "$INSTANCE/etc/artemis-users.properties" <<EOF
${LOGIN} = ${PASSWORD}
EOF
cat > "$INSTANCE/etc/artemis-roles.properties" <<EOF
${ROLE} = ${LOGIN}
EOF

if [ -n "${ARTEMIS_LOG_LEVEL:-}" ]; then
    sed -i "s/^rootLogger.level=.*/rootLogger.level=${ARTEMIS_LOG_LEVEL}/" \
        "$INSTANCE/etc/log4j2.properties" || true
fi

"$INSTANCE/bin/artemis" run &
BROKER_PID=$!
APP_PID=""

cleanup() {
    kill -TERM "$BROKER_PID" 2>/dev/null || true
    if [ -n "$APP_PID" ]; then
        kill -TERM "$APP_PID" 2>/dev/null || true
    fi
    wait 2>/dev/null || true
}
trap cleanup TERM INT

uvicorn main:app --host 0.0.0.0 --port 8180 &
APP_PID=$!

while kill -0 "$BROKER_PID" 2>/dev/null && kill -0 "$APP_PID" 2>/dev/null; do
    sleep 1
done

cleanup
