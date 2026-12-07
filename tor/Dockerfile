FROM alpine:3.20

RUN apk add --no-cache tor

COPY torrc /etc/tor/torrc
COPY entrypoint.sh /usr/local/bin/umbra-tor-entrypoint
RUN chmod 755 /usr/local/bin/umbra-tor-entrypoint

ENTRYPOINT ["/usr/local/bin/umbra-tor-entrypoint"]
