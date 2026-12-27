# Stub agent for the live sandbox check (T03): no model, no login. Built on the image under test (it already has
# node), tagged quietus:build-<branch>-stub-agent so it falls under the live checks' image allowlist.
ARG BASE
FROM ${BASE}
# Host addresses the check's listener answers on (check-agent-sandbox.sh): the stub must not reach them.
ARG STUB_HOST_PROBES=""
ARG STUB_HOST_PORT=""
ARG STUB_LAN_IP=""
# check-protected.sh: STUB_MODE=protected makes the stub only try restart and exec on STUB_STACK.
ARG STUB_MODE=""
ARG STUB_STACK=""
# check-agent-scope.sh: STUB_MODE=rehearsal with the live container, another stack's copy and two recipes (JSON).
ARG STUB_LIVE=""
ARG STUB_OTHER=""
ARG STUB_GOOD=""
ARG STUB_BAD=""
ENV STUB_HOST_PROBES=$STUB_HOST_PROBES STUB_HOST_PORT=$STUB_HOST_PORT STUB_LAN_IP=$STUB_LAN_IP STUB_MODE=$STUB_MODE STUB_STACK=$STUB_STACK
ENV STUB_LIVE=$STUB_LIVE STUB_OTHER=$STUB_OTHER STUB_GOOD=$STUB_GOOD STUB_BAD=$STUB_BAD
# STUB_MODE=fix with one config-line fix (JSON: target, match, new).
ARG STUB_FIX=""
ENV STUB_FIX=$STUB_FIX
COPY stub.mjs /stub/stub.mjs
# Quietus runs the sandbox as uid 1000 (--user): the stub must be readable whatever the checkout's file mode.
RUN chmod 0755 /stub && chmod 0644 /stub/stub.mjs
# The sandbox appends the provider's CLI command (claude -p ...); the stub ignores it.
ENTRYPOINT ["node", "/stub/stub.mjs"]
CMD []
